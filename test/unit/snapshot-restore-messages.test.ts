import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { BackingFileStatStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	localImageUntouched,
	mountedAgainText,
	unconfirmedWorktreeError,
} from "../../packages/coding-agent/src/core/snapshots/restore.js";

const why = "its image was written after the save.";

describe("the refusal of a restore over a worktree Atomic can't compare with what it saved", () => {
	test("names the restore of the head that forces it, on the same folder", () => {
		const error = unconfirmedWorktreeError("/work/repo", "main", 7, why, {});
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			'"/work/repo" holds a worktree of chain "main" that Atomic set up, and Atomic can\'t tell whether it has unsaved ' +
				"changes: its image was written after the save. Nothing was restored. To keep any changes, save them first " +
				"(`atomic snapshots save --worktree /work/repo`, or `atomic snapshots fork --new-chain --worktree /work/repo` " +
				"when the chain's head has moved on); then, or right away to discard them, restore generation 7 with " +
				"`atomic snapshots restore --into /work/repo --force` (force: true).",
		);
	});

	test("names the generation or snapshot asked for", () => {
		assert.ok(
			unconfirmedWorktreeError("/work/repo", "main", 3, why, { generation: 3 }).message.endsWith(
				"with `atomic snapshots restore --generation 3 --into /work/repo --force` (force: true).",
			),
		);
		assert.ok(
			unconfirmedWorktreeError("/work/repo", "main", 3, why, {
				snapshotId: "snap one",
				generation: 3,
			}).message.endsWith(
				"with `atomic snapshots restore --snapshot 'snap one' --into /work/repo --force` (force: true).",
			),
		);
	});

	test("names a rollback by the worktree it rolls back", () => {
		assert.ok(
			unconfirmedWorktreeError("/work/my repo", "main", 2, why, { rollback: true, generation: 2 }).message.endsWith(
				"to discard them, restore generation 2 with `atomic snapshots rollback --generation 2 --worktree '/work/my repo' --force` (force: true).",
			),
		);
	});
});

describe("what a restore that mounted the worktree's own image again says", () => {
	const report = { chain: "main", generation: 4, baseId: "base-1" };

	test("with unsaved changes kept", () => {
		assert.equal(
			mountedAgainText("/work/repo", { ...report, mountedAgain: { unsavedChanges: true } }),
			"Mounted /work/repo again; its unsaved changes are kept (changes since generation 4 of chain main, base base-1).",
		);
	});

	test("as saved", () => {
		assert.equal(
			mountedAgainText("/work/repo", { ...report, mountedAgain: { unsavedChanges: false } }),
			"Mounted /work/repo again (generation 4 of chain main, base base-1, as saved).",
		);
	});
});

describe("whether a worktree's image file is still the one recorded", () => {
	const recorded: BackingFileStatStamp = {
		dev: "2049",
		ino: "131",
		size: "1048576",
		mtimeNs: "1765000000000000000",
		ctimeNs: "1765000000000000000",
		mode: 0o100600,
	};
	const remounted = { ...recorded, mtimeNs: "1765000000500000000", ctimeNs: "1765000000500000000" };

	test("with its files shown unchanged, only the file itself must be the same", () => {
		assert.equal(localImageUntouched(recorded, remounted, true, false), true);
		assert.equal(localImageUntouched(recorded, { ...remounted, ino: "132" }, true, true), false);
	});

	test("without that, only a matching host digest counts as untouched, never file times alone", () => {
		assert.equal(localImageUntouched(recorded, remounted, false, true), true);
		assert.equal(localImageUntouched(recorded, { ...recorded }, false, false), false);
		assert.equal(localImageUntouched(recorded, remounted, false, false), false);
	});

	test("never when either stamp is missing", () => {
		assert.equal(localImageUntouched(undefined, recorded, true, true), false);
		assert.equal(localImageUntouched(recorded, undefined, true, true), false);
	});
});
