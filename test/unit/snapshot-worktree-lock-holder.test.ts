/**
 * Who a refusal of a busy worktree names. The worktree's lock leaves a holder file naming the process that holds it,
 * with its start time when that can be read, so another Atomic can tell it from a later process with the same pid. A
 * refusal names that process only when the file describes one; a file it can't trust names no one. A second restore
 * into the same image refuses too, as something to retry.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { processStartTokenAsync } from "../../packages/coding-agent/src/core/process-start-token.js";
import {
	lockRestoreSlot,
	lockWorktree,
	worktreeLockHolderPath,
} from "../../packages/coding-agent/src/core/snapshots/restore-slot.js";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

const roots: string[] = [];

afterEach(() => {
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function worktree(): { readonly mountPoint: string; readonly stateDir: string } {
	const root = mkdtempSync(join(tmpdir(), "atomic-worktree-holder-"));
	roots.push(root);
	return { mountPoint: join(root, "wt"), stateDir: join(root, "state") };
}

/** The message a second lock of the worktree refuses with while its holder file holds `holder`. */
async function refusalWithHolder(holder: unknown): Promise<string> {
	const { mountPoint, stateDir } = worktree();
	const held = await lockWorktree(mountPoint, stateDir, "save");
	try {
		writeFileSync(worktreeLockHolderPath(stateDir), JSON.stringify(holder));
		const error = await lockWorktree(mountPoint, stateDir, "restore").then(
			() => assert.fail("the worktree was locked twice"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		return error.message.replace(mountPoint, "WT");
	} finally {
		await held.release();
	}
}

const unnamed =
	"Another save or restore of the worktree at WT is running. Wait for it to finish, then run the command again.";
const named = (operation: string) =>
	`Another ${operation} of the worktree at WT is running (atomic, pid 4242). Wait for it to finish, then run the command again.`;

describe("the process a busy worktree's refusal names", () => {
	// A holder on another host can't be checked from here, so it is taken as running.
	const elsewhere = { host: "build-box", pid: 4242 };

	test("is the one its holder file describes, for every operation, with or without a start time", async () => {
		assert.equal(await refusalWithHolder({ ...elsewhere, operation: "init" }), named("init"));
		assert.equal(await refusalWithHolder({ ...elsewhere, operation: "save" }), named("save"));
		assert.equal(
			await refusalWithHolder({ ...elsewhere, started: "1765000000000", operation: "restore" }),
			named("restore"),
		);
	});

	test("is no one when the holder file names a host, pid, start time or operation it can't trust", async () => {
		for (const holder of [
			{ host: 42, pid: 4242, operation: "save" },
			{ host: "build-box", pid: 42.5, operation: "save" },
			{ host: "build-box", pid: "4242", operation: "save" },
			{ host: "build-box", pid: 4242, started: 1765000000000, operation: "save" },
			{ host: "build-box", pid: 4242, operation: "delete" },
		]) {
			assert.equal(await refusalWithHolder(holder), unnamed, JSON.stringify(holder));
		}
	});
});

describe("the holder file a worktree's lock leaves", () => {
	test("names this process by host, pid, operation and the start time that tells it from a later one", async () => {
		const { mountPoint, stateDir } = worktree();
		const started = await processStartTokenAsync(process.pid);
		const held = await lockWorktree(mountPoint, stateDir, "init");
		try {
			assert.deepEqual(JSON.parse(readFileSync(worktreeLockHolderPath(stateDir), "utf8")), {
				host: hostname(),
				pid: process.pid,
				...(started === undefined ? {} : { started }),
				operation: "init",
			});
		} finally {
			await held.release();
		}
	});
});

describe("a second restore into an image another restore is writing", () => {
	test("is refused as busy and retryable, naming the image", async () => {
		const { mountPoint, stateDir } = worktree();
		const target = join(stateDir, "..", "worktree.img");
		const worktreeLock = await lockWorktree(mountPoint, stateDir, "restore");
		const first = await lockRestoreSlot(mountPoint, stateDir, target, worktreeLock);
		try {
			const error = await lockRestoreSlot(mountPoint, stateDir, target, worktreeLock).then(
				() => assert.fail("two restores took the same image"),
				(e: unknown) => e,
			);
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "busy");
			assert.equal(error.retryable, true);
			assert.equal(error.message, `Another restore into "${target}" is running. Wait for it to finish, then retry.`);
		} finally {
			await first.release();
			await worktreeLock.release();
		}
	});
});
