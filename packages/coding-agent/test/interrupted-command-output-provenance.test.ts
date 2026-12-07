/** Interrupted command output recovery requires attempt-bound spool provenance on POSIX. */
import assert from "node:assert/strict";
import { chmodSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type { TaskCompletionEnvelope } from "../src/core/tasks/completion.js";
import { interruptedCommandOutput } from "../src/core/tasks/completion-message.js";
import type { OwnerId, Sequence, TaskId } from "../src/core/tasks/contracts.js";

const createdPaths: string[] = [];

afterEach(() => {
	for (const path of createdPaths.splice(0).reverse()) {
		rmSync(path, { force: true });
	}
});

function createPrivateSpool(name: string, body: string, mode = 0o600): { path: string; dev: string; ino: string } {
	const path = join(tmpdir(), name);
	writeFileSync(path, body, { mode });
	chmodSync(path, mode);
	createdPaths.push(path);
	const stats = statSync(path, { bigint: true });
	return { path, dev: String(stats.dev), ino: String(stats.ino) };
}

function interruptedEnvelope(overrides: Partial<TaskCompletionEnvelope> = {}): TaskCompletionEnvelope {
	return {
		completionId: "restart-interrupted:prov-test:owner-1-0:task-1-0-7",
		ownerId: "owner-1-0" as OwnerId,
		taskId: "task-1-0-7" as TaskId,
		terminalSequence: "0" as Sequence,
		result: { kind: "cancelled", cause: "shutdown" },
		display: false,
		taskKind: "command",
		interruptedByRestart: true,
		launcher: { token: "424242-aaaaaaaaaaaaaaaa", pid: 424242, host: hostname() },
		...overrides,
	};
}

describe("interruptedCommandOutput spool provenance", () => {
	const skipNonPosix = process.platform === "win32";

	test.skipIf(skipNonPosix)(
		"legacy envelopes without bound spool provenance omit output even when a colliding PID file exists",
		async () => {
			const pid = 424201;
			const taskId = "task-1-0-19" as TaskId;
			createPrivateSpool(
				`atomic-command-${pid}-${taskId}.1700000000000-${"a".repeat(32)}`,
				"sensitive output from an earlier process with the same PID\n",
			);

			const excerpt = await interruptedCommandOutput(
				interruptedEnvelope({
					taskId,
					launcher: { token: `${pid}-bbbbbbbbbbbbbbbb`, pid, host: hostname() },
				}),
			);

			assert.equal(excerpt, undefined);
		},
	);

	test.skipIf(skipNonPosix)(
		"reads the bound private spool file when nonce and device/inode identity match",
		async () => {
			const pid = 424202;
			const taskId = "task-1-0-20" as TaskId;
			const spoolFile = `atomic-command-${pid}-${taskId}.1700000000001-${"b".repeat(32)}`;
			const { dev, ino } = createPrivateSpool(spoolFile, "line 1\nline 2\n");

			const excerpt = await interruptedCommandOutput(
				interruptedEnvelope({
					taskId,
					launcher: { token: `${pid}-cccccccccccccccc`, pid, host: hostname() },
					spoolFile,
					spoolDev: dev,
					spoolIno: ino,
				}),
			);

			assert.ok(excerpt !== undefined);
			assert.equal(excerpt.text, "line 1\nline 2\n");
		},
	);

	test.skipIf(skipNonPosix)(
		"refuses to read a replacement file whose inode no longer matches the recorded spool identity",
		async () => {
			const pid = 424203;
			const taskId = "task-1-0-21" as TaskId;
			const spoolFile = `atomic-command-${pid}-${taskId}.1700000000002-${"c".repeat(32)}`;
			const original = createPrivateSpool(spoolFile, "original command output\n");
			rmSync(original.path, { force: true });
			const replacement = createPrivateSpool(spoolFile, "replaced file output\n");
			// Ensure inode or device differs; force a synthetic mismatch if filesystem immediately reused inode.
			const mismatchedIno = replacement.ino === original.ino ? String(BigInt(original.ino) + 1n) : original.ino;

			// Basename alone without both dev and ino fails closed.
			assert.equal(
				await interruptedCommandOutput(
					interruptedEnvelope({
						taskId,
						launcher: { token: `${pid}-dddddddddddddddd`, pid, host: hostname() },
						spoolFile,
					}),
				),
				undefined,
			);

			const excerpt = await interruptedCommandOutput(
				interruptedEnvelope({
					taskId,
					launcher: { token: `${pid}-dddddddddddddddd`, pid, host: hostname() },
					spoolFile,
					spoolDev: original.dev,
					spoolIno: mismatchedIno,
				}),
			);

			assert.equal(excerpt, undefined);
		},
	);

	test.skipIf(skipNonPosix)(
		"rejects non-matching nonces, world/group readable spools, symlinks, path separators, and non-positive PIDs",
		async () => {
			const pid = 424204;
			const taskId = "task-1-0-22" as TaskId;
			const validName = `atomic-command-${pid}-${taskId}.1700000000003-${"d".repeat(32)}`;
			const readable = createPrivateSpool(validName, "world readable\n", 0o644);
			assert.equal(
				await interruptedCommandOutput(
					interruptedEnvelope({
						taskId,
						launcher: { token: `${pid}-eeeeeeeeeeeeeeee`, pid, host: hostname() },
						spoolFile: validName,
						spoolDev: readable.dev,
						spoolIno: readable.ino,
					}),
				),
				undefined,
			);

			// Symlink at matching spool path must never be followed.
			const target = createPrivateSpool(
				`atomic-target-${Date.now()}-${Math.random().toString(16).slice(2)}`,
				"secret\n",
			);
			const linkName = `atomic-command-${pid}-${taskId}.1700000000004-${"e".repeat(32)}`;
			const linkPath = join(tmpdir(), linkName);
			symlinkSync(target.path, linkPath);
			createdPaths.push(linkPath);
			assert.equal(
				await interruptedCommandOutput(
					interruptedEnvelope({
						taskId,
						launcher: { token: `${pid}-eeeeeeeeeeeeeeee`, pid, host: hostname() },
						spoolFile: linkName,
					}),
				),
				undefined,
			);

			// Short hex suffix (<32 hex), path traversal, foreign host, and pid <= 0 are all refused.
			for (const bad of [
				{ spoolFile: `atomic-command-${pid}-${taskId}.1700000000005-deadbeef` },
				{ spoolFile: `../${validName}` },
				{ spoolFile: validName, launcher: { token: "0-aaaaaaaaaaaaaaaa", pid: 0, host: hostname() } },
				{ spoolFile: validName, launcher: { token: `${pid}-aaaa`, pid, host: "other-host.invalid" } },
			] satisfies Partial<TaskCompletionEnvelope>[]) {
				assert.equal(await interruptedCommandOutput(interruptedEnvelope({ taskId, ...bad })), undefined);
			}
		},
	);
});
