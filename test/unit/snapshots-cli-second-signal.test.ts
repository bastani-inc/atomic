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
/** How long the whole run may take, from start to exit, before the child is killed and the test fails. */
const RUN_DEADLINE_MS = 30_000;

/**
 * A program that runs `atomic snapshots` with this process's signals, on file storage whose write check never ends. It
 * says on stderr when the check starts and when each SIGTERM arrives, so the test sends the second signal only after
 * the first was delivered.
 */
function stalledStatusScript(dir: string): string {
	const script = join(dir, "stalled-status.ts");
	const source = (path: string) => JSON.stringify(pathToFileURL(join(REPO, path)).href);
	writeFileSync(
		script,
		`import { registerSnapshotObjectStoreProvider } from ${source("packages/coding-agent/src/core/snapshot-storage/index.ts")};
import { runSnapshotsCommand } from ${source("packages/coding-agent/src/cli/snapshots-command.ts")};
let terms = 0;
process.on("SIGTERM", () => {
	terms += 1;
	process.stderr.write(\`SIGTERM \${terms}\\n\`);
});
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

/**
 * Sends SIGTERM once the check has started and a second SIGTERM once the child says the first arrived, then waits for
 * it to exit. A child that hasn't exited by the deadline is killed, and the test fails once it has been reaped.
 */
function stopTwiceOnceChecking(child: ChildProcess): Promise<Finished> {
	return new Promise((resolveFinished, reject) => {
		let stdout = "";
		let stderr = "";
		let sent = 0;
		let timedOut = false;
		const deadline = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, RUN_DEADLINE_MS);
		child.stdout!.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr!.on("data", (chunk) => {
			stderr += String(chunk);
			if (sent === 0 && stderr.includes("CHECKING\n")) {
				sent = 1;
				child.kill("SIGTERM");
			} else if (sent === 1 && stderr.includes("SIGTERM 1\n")) {
				sent = 2;
				child.kill("SIGTERM");
			}
		});
		child.on("error", (error) => {
			clearTimeout(deadline);
			child.kill("SIGKILL");
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(deadline);
			if (timedOut)
				reject(new Error(`the run didn't exit within ${RUN_DEADLINE_MS} ms after ${sent} SIGTERM(s): ${stderr}`));
			else resolveFinished({ code, stdout, stderr });
		});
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

		it(
			"exits 143 at once, with the one report a run prints, saying the checkpoint wasn't released",
			async () => {
				const finished = await run([]);
				assert.equal(finished.code, 143, finished.stderr);
				assert.equal(finished.stdout, "");
				assert.equal(finished.stderr.trimEnd().split("\n").at(-1), `Error (aborted): ${SECOND_SIGTERM.message}`);
			},
			RUN_DEADLINE_MS + 10_000,
		);

		it(
			"prints that report as JSON with --json",
			async () => {
				const finished = await run(["--json"]);
				assert.equal(finished.code, 143, finished.stderr);
				assert.deepEqual(JSON.parse(finished.stdout), { error: SECOND_SIGTERM });
			},
			RUN_DEADLINE_MS + 10_000,
		);
	},
);
