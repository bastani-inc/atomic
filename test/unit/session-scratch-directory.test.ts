import assert from "node:assert/strict";
import { basename, join, resolve } from "node:path";
import { test } from "vitest";
import { getDefaultSessionDirPath } from "../../packages/coding-agent/src/core/session-manager-paths.ts";
import { sessionScratchDir } from "../../packages/coding-agent/src/core/storage/session/scratch-directory.js";
import { getHomeDir } from "../../packages/coding-agent/src/utils/paths.ts";
import { fileExists, makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

test("session scratch paths are project-scoped without creating directories", async () => {
	const root = makeTempDirectory("atomic-session-scratch-");
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project", "nested");
		const expected = getDefaultSessionDirPath(cwd, agentDir);
		assert.equal(sessionScratchDir(agentDir, cwd, "first"), expected);
		assert.equal(sessionScratchDir(agentDir, cwd, "second"), expected);
		assert.equal(sessionScratchDir(agentDir, cwd, "../unusual/session"), expected);
		assert.equal(await fileExists(agentDir), false);
		assert.equal(await fileExists(expected), false);
		assert.notEqual(sessionScratchDir(agentDir, join(root, "other"), "first"), expected);
		// The folder name that both cwds once shared (#7101).
		assert.notEqual(sessionScratchDir(agentDir, join(root, "project-nested"), "first"), expected);
	} finally {
		removeTempDirectory(root);
	}
});

test("session scratch paths resolve relative paths and keep both separator styles apart", () => {
	assert.equal(
		sessionScratchDir(".agent", "project/../project", ""),
		sessionScratchDir(resolve(".agent"), resolve("project"), ""),
	);
	const mixed = sessionScratchDir(".agent", "project\\nested:folder", "session");
	assert.match(basename(mixed), /-project-nested-folder--[0-9a-f]{12}$/);
	assert.notEqual(mixed, sessionScratchDir(".agent", "project/nested/folder", "session"));
});

test("session scratch paths expand home directories without trimming project names", () => {
	const home = getHomeDir();
	const scratch = sessionScratchDir("~/agent", "~/ project ", "session");
	assert.equal(scratch, getDefaultSessionDirPath(join(home, " project "), join(home, "agent")));
	assert.match(basename(scratch), /- project --[0-9a-f]{12}$/);
});
