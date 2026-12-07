import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";

// Nothing here mounts an image: the mount check `on` runs passes.
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async ({ imageDir }: { readonly imageDir: string }) => ({
		ok: true,
		ms: 1,
		message: `Made, mounted and detached a test disk image in "${imageDir}".`,
	}),
}));

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Project {
	readonly agentDir: string;
	readonly cwd: string;
	readonly projectFile: string;
	readonly storageUrl: string;
}

function project(options: { readonly trusted: boolean }): Project {
	const root = mkdtempSync(join(tmpdir(), "atomic-cli-project-writes-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const store = join(root, "store");
	for (const dir of [agentDir, join(cwd, ".atomic"), store]) mkdirSync(dir, { recursive: true });
	if (options.trusted)
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
	// A project with settings of its own needs trust before Atomic writes them.
	else writeFileSync(join(cwd, ".atomic", "settings.json"), "{}\n");
	return { agentDir, cwd, projectFile: join(cwd, ".atomic", "settings.json"), storageUrl: pathToFileURL(store).href };
}

async function cli(p: Project, args: readonly string[], env: NodeJS.ProcessEnv = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd: p.cwd,
		agentDir: p.agentDir,
		env: { ATOMIC_SNAPSHOTS_IMAGE_DIR: join(p.agentDir, "images"), ...env },
		stdout: (line) => out.push(line),
		stderr: (line) => err.push(line),
	});
	return { code, out, err };
}

const LEFT_OUT =
	"Error: ATOMIC_SNAPSHOTS_SETTINGS_SOURCES leaves out project settings, so Atomic won't change .atomic/settings.json here. Unset ATOMIC_SNAPSHOTS_SETTINGS_SOURCES or add project to it (ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags,user,project), or leave out --project to change your global settings.";
const UNTRUSTED =
	"Error: This project is not trusted, so Atomic won't change its .atomic/settings.json. Open Atomic in this folder and choose to trust the project, or leave out --project to change your global settings.";

describe("atomic snapshots on, off and storage with --project", () => {
	test("refuse when ATOMIC_SNAPSHOTS_SETTINGS_SOURCES leaves out project settings, and write nothing", async () => {
		const p = project({ trusted: true });
		for (const args of [
			["on", "--project", "--storage", p.storageUrl],
			["off", "--project"],
			["storage", p.storageUrl, "--project"],
		]) {
			const refused = await cli(p, args, { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags,user" });
			assert.deepEqual([refused.code, refused.out, refused.err], [1, [], [LEFT_OUT]], args.join(" "));
		}
		assert.equal(existsSync(p.projectFile), false);
	});

	test("refuse in a project that isn't trusted, and write nothing", async () => {
		const p = project({ trusted: false });
		for (const args of [
			["on", "--project", "--storage", p.storageUrl],
			["off", "--project"],
			["storage", p.storageUrl, "--project"],
		]) {
			const refused = await cli(p, args);
			assert.deepEqual([refused.code, refused.out, refused.err], [1, [], [UNTRUSTED]], args.join(" "));
		}
		assert.equal(readFileSync(p.projectFile, "utf8"), "{}\n");
	});

	test("write a trusted project's settings when the sources include it, and the global settings without --project", async () => {
		const p = project({ trusted: true });
		const env = { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags,project,user" };
		assert.equal((await cli(p, ["storage", p.storageUrl, "--project"], env)).code, 0);
		assert.deepEqual(JSON.parse(readFileSync(p.projectFile, "utf8")).snapshots, { storage: p.storageUrl });
		assert.equal((await cli(p, ["off", "--project"], env)).code, 0);
		assert.deepEqual(JSON.parse(readFileSync(p.projectFile, "utf8")).snapshots, { storage: p.storageUrl, on: false });

		const global = await cli(p, ["off"], { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags,user" });
		assert.deepEqual([global.code, global.out], [0, ["Snapshots turned off in global settings."]]);
	});
});
