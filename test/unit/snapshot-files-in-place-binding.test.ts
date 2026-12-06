import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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

		await assert.rejects(makeTreeMatch(earlier, live, { saved: folder("atomic-files-binding-saved-") }), {
			code: "os-mismatch",
			message: "Atomic's native module can't change a worktree's files in place. Rebuild or reinstall Atomic.",
		});
	});
});
