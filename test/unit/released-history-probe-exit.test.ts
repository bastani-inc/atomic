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
/** How long the boot lookup that answers takes: long enough that a process that does not wait for it ends first. */
const SLOW_LOOKUP_SECONDS = 0.2;
/** How long the lookup the process left behind may take to start and write down its process id. */
const LOOKUP_START_WAIT_MS = 30_000;
/** What `sysctl -n kern.boottime` prints. */
const BOOT_TIME = "{ sec = 1730000000, usec = 123456 } Sun Oct 27 03:33:20 2024";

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

/** Runs the fixture with a boot lookup on PATH that answers after a moment, or never; resolves once it has ended. */
async function runWithLookup(command: readonly string[], mode: "release" | "close", lookupAnswers: boolean) {
	const bin = join(temp, "bin");
	const marker = join(temp, "lookup.pid");
	mkdirSync(bin);
	const lookup = join(bin, "sysctl");
	const answer = lookupAnswers
		? `sleep ${SLOW_LOOKUP_SECONDS}\necho "${BOOT_TIME}"\n`
		: `exec sleep ${LOOKUP_SECONDS}\n`;
	writeFileSync(lookup, `#!/bin/sh\necho $$ > "${marker}.new"\nmv "${marker}.new" "${marker}"\n${answer}`);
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
	if (!lookupAnswers) lookupPid = pid;
	return { code, stdout, stderr, lookupRunning: running(pid) };
}

test.skipIf(process.platform === "win32").each(RUNTIMES)(
	"$name: a script awaiting a release stays alive through the boot lookup and ends once the history is moved",
	async ({ command }) => {
		const ended = await runWithLookup(command(), "release", true);
		assert.equal(ended.stdout, "released to disk\n", `the process ended before the release did: ${ended.stderr}`);
		assert.equal(ended.code, 0, ended.stderr);
	},
	CHILD_TIMEOUT_MS + LOOKUP_START_WAIT_MS,
);

test.skipIf(process.platform === "win32").each(RUNTIMES)(
	"$name: a store closing while its first release waits for the boot lookup closes at once, and the process keeps its output and exit code",
	async ({ command }) => {
		const ended = await runWithLookup(command(), "close", false);
		assert.equal(ended.stdout, "closed\n", `the process ended inside the store's close: ${ended.stderr}`);
		assert.equal(ended.code, 1, ended.stderr);
		assert.ok(ended.lookupRunning, "the close waited for the boot lookup to end");
	},
	CHILD_TIMEOUT_MS + LOOKUP_START_WAIT_MS,
);
