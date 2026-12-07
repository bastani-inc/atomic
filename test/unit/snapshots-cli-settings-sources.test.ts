/**
 * ATOMIC_SNAPSHOTS_SETTINGS_SOURCES names the settings files a host run may read. `atomic snapshots` never opens a file
 * the sources leave out. Each left-out file here is a named pipe: opening it waits for a writer, so a command that opened
 * it would never finish. The command runs in a child process, so a wait inside it can't stop this test's deadline.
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
/** How long a command may take before the test takes it as waiting on a pipe it opened. */
const DEADLINE_MS = 20_000;
const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface Workspace {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly store: string;
}

function workspace(): Workspace {
	const root = mkdtempSync(join(tmpdir(), "atomic-settings-sources-"));
	dirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".atomic"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	return { root, cwd, agentDir, store: pathToFileURL(join(root, "store")).href };
}

function namedPipe(path: string): void {
	const made = spawnSync("mkfifo", [path]);
	assert.equal(made.status, 0, String(made.stderr));
}

interface Finished {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs `atomic snapshots args` in a child process with these settings sources; rejects if it outlives the deadline. */
function runWithSources(ws: Workspace, sources: string, args: readonly string[]): Promise<Finished> {
	const script = join(ws.root, "run.ts");
	writeFileSync(
		script,
		`import { runSnapshotsCommand } from ${JSON.stringify(pathToFileURL(join(REPO, "packages/coding-agent/src/cli/snapshots-command.ts")).href)};
process.exit(await runSnapshotsCommand(${JSON.stringify(args)}, {
	cwd: ${JSON.stringify(ws.cwd)},
	agentDir: ${JSON.stringify(ws.agentDir)},
	env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: ${JSON.stringify(sources)} },
}));
`,
	);
	return new Promise((resolveFinished, reject) => {
		const child = spawn(bunExecutable(), [script], { cwd: ws.root, stdio: ["ignore", "pipe", "pipe"] });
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
			if (timedOut) {
				reject(
					new Error(
						`${args.join(" ")} didn't finish in ${DEADLINE_MS} ms: it opened a settings file the sources leave out`,
					),
				);
			} else resolveFinished({ code, stdout, stderr });
		});
	});
}

describe.skipIf(process.platform === "win32")(
	"settings files the settings sources leave out (needs named pipes)",
	() => {
		it(
			"status reads neither settings file when the sources name only the environment and flags",
			async () => {
				const ws = workspace();
				namedPipe(join(ws.agentDir, "settings.json"));
				namedPipe(join(ws.cwd, ".atomic", "settings.json"));
				const finished = await runWithSources(ws, "env,flags", ["status", "--json"]);
				assert.equal(finished.code, 0, finished.stderr);
				assert.deepEqual(
					((parsed) => [parsed.on, parsed.source])(JSON.parse(finished.stdout) as Record<string, unknown>),
					[false, "default"],
				);
			},
			DEADLINE_MS + 10_000,
		);

		it(
			"off and storage don't read a trusted project's settings when the sources leave them out",
			async () => {
				for (const [args, said] of [
					[["off"], "Snapshots turned off in global settings."],
					[["storage", "STORE"], "Saved snapshot storage STORE (local) in global settings."],
				] as const) {
					const ws = workspace();
					writeFileSync(
						join(ws.agentDir, "settings.json"),
						`${JSON.stringify({ defaultProjectTrust: "always" })}\n`,
					);
					namedPipe(join(ws.cwd, ".atomic", "settings.json"));
					const command = args.map((arg) => (arg === "STORE" ? ws.store : arg));
					const finished = await runWithSources(ws, "user,env,flags", command);
					assert.deepEqual(
						[finished.code, finished.stdout.trimEnd()],
						[0, said.replace("STORE", ws.store)],
						`${command.join(" ")}: ${finished.stderr}`,
					);
				}
			},
			2 * DEADLINE_MS + 10_000,
		);
	},
);
