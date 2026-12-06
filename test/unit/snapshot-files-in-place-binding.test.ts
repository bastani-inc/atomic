import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

// A native module built before folder handles existed: it loads, but has no `openWorktreeFolder`.
vi.mock("../../packages/coding-agent/src/utils/module-require.js", () => ({
	createModuleRequire: () => () => ({}),
}));

const { makeTreeMatch } = await import("../../packages/coding-agent/src/core/snapshots/files-in-place.js");

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function folder(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

describe("restoring files in place with a native module that can't", () => {
	test("is refused with what to do, before any file changes", async () => {
		const earlier = folder("atomic-files-binding-earlier-");
		const live = folder("atomic-files-binding-live-");
		writeFileSync(join(earlier, "app.js"), "v1\n");
		writeFileSync(join(live, "app.js"), "v2\n");
		writeFileSync(join(live, "notes.txt"), "only in the live worktree\n");
		const saved = folder("atomic-files-binding-saved-");
		cpSync(live, saved, { recursive: true });

		await assert.rejects(makeTreeMatch(earlier, live, { saved }), {
			code: "os-mismatch",
			message: "Atomic's native module can't change a worktree's files in place. Rebuild or reinstall Atomic.",
		});

		assert.deepEqual(readdirSync(live).sort(), ["app.js", "notes.txt"], "nothing added, moved or removed");
		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v2\n");
		assert.equal(readFileSync(join(live, "notes.txt"), "utf8"), "only in the live worktree\n");
	});
});
