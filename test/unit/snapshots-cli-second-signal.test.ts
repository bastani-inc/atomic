import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "vitest";
import { bunExecutable, moduleDir } from "../helpers/runtime.ts";

const REPO = resolve(moduleDir(import.meta.url), "..", "..");
const SECOND_SIGTERM = {
	code: "aborted",
	message:
		"Stopped by a second SIGTERM, before it finished and before it released any checkpoint it held: the mount helper keeps that copy until it lets it go. If it got as far as updating the chain head, `atomic snapshots head` shows it.",
	retryable: true,
};
const STARTUP_TIMEOUT_MS = 20_000;

/** A program that runs `atomic snapshots` with this process's signals, on file storage whose write check never ends. */
function stalledStatusScript(dir: string): string {
	const script = join(dir, "stalled-status.ts");
	const source = (path: string) => JSON.stringify(pathToFileURL(join(REPO, path)).href);
	writeFileSync(
		script,
		`import { registerSnapshotObjectStoreProvider } from ${source("packages/coding-agent/src/core/snapshot-storage/index.ts")};
import { runSnapshotsCommand } from ${source("packages/coding-agent/src/cli/snapshots-command.ts")};
const stall = () => {
	process.stderr.write("CHECKING\\n");
	return new Promise<never>(() => {});
};
registerSnapshotObjectStoreProvider("file", (parsed) => ({
	storageType: "local",
	url: parsed.canonicalUrl,
	putIfAbsent: stall,
	writeProbe: stall,
	close: async () => {},
}) as never);
process.exit(await runSnapshotsCommand(process.argv.slice(2), { cwd: process.cwd(), agentDir: process.env.FIXTURE_AGENT_DIR! }));
`,
	);
	return script;
}

interface Finished {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

function stopTwiceOnceChecking(child: ChildProcess): Promise<Finished> {
	return new Promise((resolveFinished, reject) => {
		let stdout = "";
		let stderr = "";
		let signalled = false;
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`the check never started: ${stderr}`));
		}, STARTUP_TIMEOUT_MS);
		child.stdout!.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr!.on("data", (chunk) => {
			stderr += String(chunk);
			if (!signalled && stderr.includes("CHECKING\n")) {
				signalled = true;
				clearTimeout(timer);
				child.kill("SIGTERM");
				setTimeout(() => child.kill("SIGTERM"), 100);
			}
		});
		child.on("error", reject);
		child.on("close", (code) => resolveFinished({ code, stdout, stderr }));
	});
}

describe.skipIf(process.platform === "win32")(
	"a second SIGTERM while the first one's stop waits (Windows has no SIGTERM to send)",
	() => {
		const dirs: string[] = [];
		afterEach(() => {
			while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
		});

		const run = (args: readonly string[]) => {
			const dir = mkdtempSync(join(tmpdir(), "atomic-second-signal-"));
			dirs.push(dir);
			const child = spawn(
				bunExecutable(),
				[
					stalledStatusScript(dir),
					"status",
					"--check",
					"--storage",
					pathToFileURL(join(dir, "store")).href,
					...args,
				],
				{
					cwd: dir,
					env: { ...process.env, FIXTURE_AGENT_DIR: join(dir, "agent") },
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			return stopTwiceOnceChecking(child);
		};

		it("exits 143 at once, with the one report a run prints, saying the checkpoint wasn't released", async () => {
			const finished = await run([]);
			assert.equal(finished.code, 143, finished.stderr);
			assert.equal(finished.stdout, "");
			assert.equal(finished.stderr.trimEnd().split("\n").at(-1), `Error (aborted): ${SECOND_SIGTERM.message}`);
		});

		it("prints that report as JSON with --json", async () => {
			const finished = await run(["--json"]);
			assert.equal(finished.code, 143, finished.stderr);
			assert.deepEqual(JSON.parse(finished.stdout), { error: SECOND_SIGTERM });
		});
	},
);
