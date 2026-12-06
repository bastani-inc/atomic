import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

/** A native module that can't be loaded, as with an Atomic build whose native binary is missing. */
vi.mock("../../packages/coding-agent/src/utils/module-require.js", () => ({
	createModuleRequire: () => () => {
		throw new Error("Cannot find module '@bastani/atomic-natives'");
	},
}));

const { CHANGE_TIME_MARGIN_MS, readClock, readWorktreeListing, worktreeMatchesRecordedListing } = await import(
	"../../packages/coding-agent/src/core/snapshots/worktree-changes.js"
);

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("a worktree's recorded listing without the native monotonic clock", () => {
	test("is compared in the process that recorded it, and never in another one", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-clock-without-native-"));
		tempDirs.push(root);
		writeFileSync(join(root, "README.md"), "readme\n");
		await new Promise((resolveSleep) => setTimeout(resolveSleep, CHANGE_TIME_MARGIN_MS + 50));

		const fixedAt = await readClock();
		// Only this process's own clock can be read: the reading says whose it is.
		assert.match(fixedAt.bootId, new RegExp(`/process-${process.pid}-\\d+$`, "u"));
		assert.ok(Math.abs(fixedAt.wallMs - Date.now()) < 1000, `${fixedAt.wallMs}`);
		const recorded = { digest: (await readWorktreeListing(root)).digest, fixedAt };
		assert.equal(await worktreeMatchesRecordedListing(root, recorded), true);

		// A reading another process took on its own clock can't be compared with this one.
		const elsewhere = { ...fixedAt, bootId: fixedAt.bootId.replace(/\/process-\d+-\d+$/u, "/process-1-1") };
		assert.equal(await worktreeMatchesRecordedListing(root, { ...recorded, fixedAt: elsewhere }), false);
	});
});
