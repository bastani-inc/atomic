/**
 * ATOMIC_SNAPSHOTS_SETTINGS_SOURCES names the settings files a host run may read. `atomic snapshots` never opens a file
 * the sources leave out. Each left-out file here is a named pipe: opening it waits for a writer, so a command that
 * opened it would stop there.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it, vi } from "vitest";

vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async () => ({ ok: true, ms: 1, message: "mounted a test image" }),
}));

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");

const WAIT_MS = 5_000;
const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function workspace(): { readonly cwd: string; readonly agentDir: string; readonly store: string } {
	const root = mkdtempSync(join(tmpdir(), "atomic-settings-sources-"));
	dirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".atomic"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	return { cwd, agentDir, store: pathToFileURL(join(root, "store")).href };
}

function namedPipe(path: string): string {
	const made = spawnSync("mkfifo", [path]);
	assert.equal(made.status, 0, String(made.stderr));
	return path;
}

/**
 * Runs `atomic snapshots args` and says whether it finished without opening any of `pipes`. If it is still running
 * after WAIT_MS, it is waiting on a pipe it opened: the pipes get an empty settings object so it can finish.
 */
async function finishesWithoutOpening(
	args: readonly string[],
	ws: ReturnType<typeof workspace>,
	sources: string,
	pipes: readonly string[],
): Promise<boolean> {
	const run = runSnapshotsCommand(args, {
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: sources },
		stdout: () => undefined,
		stderr: () => undefined,
	});
	let finished = false;
	void run.then(() => {
		finished = true;
	});
	const waited = await Promise.race([
		run.then(() => true),
		new Promise<false>((resolve) => setTimeout(() => resolve(false), WAIT_MS)),
	]);
	while (!finished) {
		for (const pipe of pipes) {
			try {
				const fd = openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
				writeSync(fd, "{}");
				closeSync(fd);
			} catch {
				// Nothing has this pipe open for reading.
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return waited;
}

describe.skipIf(process.platform === "win32")(
	"settings files the settings sources leave out (needs named pipes)",
	() => {
		it("status reads neither settings file when the sources name only the environment and flags", async () => {
			const ws = workspace();
			const pipes = [
				namedPipe(join(ws.agentDir, "settings.json")),
				namedPipe(join(ws.cwd, ".atomic", "settings.json")),
			];
			assert.equal(await finishesWithoutOpening(["status", "--json"], ws, "env,flags", pipes), true);
		}, 30_000);

		it("on, off and storage don't read a trusted project's settings when the sources leave them out", async () => {
			for (const args of [["on", "--storage"], ["off"], ["storage"]]) {
				const ws = workspace();
				writeFileSync(join(ws.agentDir, "settings.json"), `${JSON.stringify({ defaultProjectTrust: "always" })}\n`);
				const pipe = namedPipe(join(ws.cwd, ".atomic", "settings.json"));
				const command = args[0] === "off" ? args : [...args, ws.store];
				assert.equal(await finishesWithoutOpening(command, ws, "user,env,flags", [pipe]), true, command.join(" "));
			}
		}, 60_000);
	},
);
