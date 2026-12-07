/**
 * When ATOMIC_SNAPSHOTS_SETTINGS_SOURCES leaves out project settings, Atomic doesn't open the project's settings file
 * for snapshot settings, not even to see whether it has any. The file here is a named pipe: opening it waits for a
 * writer, so a run that opened it would never finish. The command runs in a child process, so that wait can't stop
 * this test's deadline.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "vitest";
import { bunExecutable, moduleDir } from "../helpers/runtime.ts";

const REPO = resolve(moduleDir(import.meta.url), "..", "..");
const DEADLINE_MS = 20_000;
const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface Finished {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs `atomic snapshots status --json` in `cwd` in a child process; rejects if it outlives the deadline. */
function status(root: string, cwd: string, agentDir: string, sources: string): Promise<Finished> {
	const script = join(root, "status.ts");
	writeFileSync(
		script,
		`import { runSnapshotsCommand } from ${JSON.stringify(pathToFileURL(join(REPO, "packages/coding-agent/src/cli/snapshots-command.ts")).href)};
process.exit(await runSnapshotsCommand(["status", "--json"], {
	cwd: ${JSON.stringify(cwd)},
	agentDir: ${JSON.stringify(agentDir)},
	env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: ${JSON.stringify(sources)} },
}));
`,
	);
	return new Promise((resolveFinished, reject) => {
		const child = spawn(bunExecutable(), [script], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const deadline = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, DEADLINE_MS);
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", (error) => {
			clearTimeout(deadline);
			child.kill("SIGKILL");
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(deadline);
			if (timedOut)
				reject(new Error(`status didn't finish in ${DEADLINE_MS} ms: it opened the project's settings file`));
			else resolveFinished({ code, stdout, stderr });
		});
	});
}

describe.skipIf(process.platform === "win32")(
	"a project's settings file the settings sources leave out (needs named pipes)",
	() => {
		it(
			"isn't opened, even in a project that would be trusted",
			async () => {
				const root = mkdtempSync(join(tmpdir(), "atomic-sources-project-file-"));
				dirs.push(root);
				const cwd = join(root, "project");
				const agentDir = join(root, "agent");
				mkdirSync(join(cwd, ".atomic"), { recursive: true });
				mkdirSync(agentDir, { recursive: true });
				writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ defaultProjectTrust: "always" })}\n`);
				const made = spawnSync("mkfifo", [join(cwd, ".atomic", "settings.json")]);
				assert.equal(made.status, 0, String(made.stderr));

				const finished = await status(root, cwd, agentDir, "user,env,flags");
				assert.equal(finished.code, 0, finished.stderr);
				const report = JSON.parse(finished.stdout) as Record<string, unknown>;
				assert.deepEqual([report.on, report.source, report.configError], [false, "default", null]);
			},
			DEADLINE_MS + 10_000,
		);
	},
);

describe.skipIf(process.platform === "win32")(
	"a global settings file the settings sources leave out, with the project's (needs named pipes)",
	() => {
		it(
			"isn't opened",
			async () => {
				const root = mkdtempSync(join(tmpdir(), "atomic-sources-global-file-"));
				dirs.push(root);
				const cwd = join(root, "project");
				const agentDir = join(root, "agent");
				mkdirSync(cwd, { recursive: true });
				mkdirSync(agentDir, { recursive: true });
				const made = spawnSync("mkfifo", [join(agentDir, "settings.json")]);
				assert.equal(made.status, 0, String(made.stderr));

				const finished = await status(root, cwd, agentDir, "env,flags");
				assert.equal(finished.code, 0, finished.stderr);
				const report = JSON.parse(finished.stdout) as Record<string, unknown>;
				assert.deepEqual([report.on, report.source, report.configError], [false, "default", null]);
			},
			DEADLINE_MS + 10_000,
		);
	},
);
