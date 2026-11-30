import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
	bunExecutable,
	makeTempDirectory,
	readStreamText,
	removeTempDirectory,
	spawnProcess,
} from "../helpers/runtime.js";

/** Structural: loading the fixture and the modules it imports, through jiti on Node, slows with the machine. */
const CHILD_TIMEOUT_MS = 120_000;
/** How long the boot lookup that never answers runs: far past every budget here, so it is still running at the end. */
const LOOKUP_SECONDS = 600;
/** How long the lookup the process left behind may take to start and write down its process id. */
const LOOKUP_START_WAIT_MS = 30_000;

const RUNTIMES = [
	// Node 26 deprecates the `module.register()` that jiti/register calls; its warning is not the fixture's output.
	{ name: "Node", command: () => [process.execPath, "--disable-warning=DEP0205", "--import", "jiti/register"] },
	{ name: "Bun", command: () => [bunExecutable()] },
] as const;

let temp: string;
let lookupPid: number | undefined;
beforeEach(() => {
	temp = makeTempDirectory("atomic-released-history-probe-");
	lookupPid = undefined;
});
afterEach(() => {
	if (lookupPid !== undefined) {
		try {
			process.kill(lookupPid, "SIGKILL");
		} catch {
			// It already ended.
		}
	}
	removeTempDirectory(temp);
});

function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Runs the fixture with a boot lookup on PATH that never answers; resolves once the process has ended. */
async function runWithLookupThatNeverAnswers(command: readonly string[], mode: "directory" | "close") {
	const bin = join(temp, "bin");
	const marker = join(temp, "lookup.pid");
	mkdirSync(bin);
	const lookup = join(bin, "sysctl");
	writeFileSync(
		lookup,
		`#!/bin/sh\necho $$ > "${marker}.new"\nmv "${marker}.new" "${marker}"\nexec sleep ${LOOKUP_SECONDS}\n`,
	);
	chmodSync(lookup, 0o755);
	const agentDir = join(temp, "agent");
	mkdirSync(agentDir);

	const child = spawnProcess([...command, "test/fixtures/released-history-probe-exit.ts", mode, agentDir, marker], {
		env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
		stdout: "pipe",
		stderr: "pipe",
		timeout: CHILD_TIMEOUT_MS,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		readStreamText(child.stdout),
		readStreamText(child.stderr),
	]);
	await vi.waitFor(() => assert.ok(existsSync(marker), "the boot lookup started"), {
		timeout: LOOKUP_START_WAIT_MS,
	});
	const pid = Number(readFileSync(marker, "utf8").trim());
	assert.ok(Number.isInteger(pid) && pid > 0, `the boot lookup's process id: ${pid}`);
	lookupPid = pid;
	return { code, stdout, stderr, lookupRunning: running(pid) };
}

test.skipIf(process.platform === "win32").each(RUNTIMES)(
	"$name: a boot lookup still running for released history never keeps the process from exiting",
	async ({ command }) => {
		const ended = await runWithLookupThatNeverAnswers(command(), "directory");
		assert.equal(ended.code, 0, ended.stderr);
		assert.ok(ended.lookupRunning, "the process waited for the boot lookup to end before it exited");
	},
	CHILD_TIMEOUT_MS + LOOKUP_START_WAIT_MS,
);

test.skipIf(process.platform === "win32").each(RUNTIMES)(
	"$name: a store closing while its first release waits for the boot lookup closes at once, and the process keeps its output and exit code",
	async ({ command }) => {
		const ended = await runWithLookupThatNeverAnswers(command(), "close");
		assert.equal(ended.stdout, "closed\n", `the process ended inside the store's close: ${ended.stderr}`);
		assert.equal(ended.code, 1, ended.stderr);
		assert.ok(ended.lookupRunning, "the close waited for the boot lookup to end");
	},
	CHILD_TIMEOUT_MS + LOOKUP_START_WAIT_MS,
);
