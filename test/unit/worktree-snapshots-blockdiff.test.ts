import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	findCaseInsensitiveCollisions,
	isSnapshotError,
	restoreSnapshot,
	sanitizeRemoteUrl,
	saveSnapshot,
	snapshotState,
	snapshotStatus,
	windowsPathIncompatibility,
} from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { runStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";
import { restoreSnapshotInternal, saveSnapshotInternal } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { assertRpcSuccess } from "../../packages/coding-agent/src/modes/rpc/rpc-error-decoding.js";
import { createRpcErrorResponse } from "../../packages/coding-agent/src/modes/rpc/rpc-responses.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string, baseDir = tmpdir()): string {
	const dir = mkdtempSync(join(baseDir, prefix));
	tempDirs.push(dir);
	return dir;
}

function git(cwd: string, args: readonly string[]): string {
	const fullArgs = args[0] === "commit" ? ["-c", "commit.gpgsign=false", ...args] : args;
	const res = spawnSync("git", fullArgs, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
			GIT_TERMINAL_PROMPT: "0",
		},
	});
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
	}
	return res.stdout.trim();
}

function initRepo(dir: string, files: Record<string, string | Buffer> = { "README.md": "hello\n" }): string {
	mkdirSync(dir, { recursive: true });
	git(dir, ["init", "-b", "main"]);
	for (const [rel, content] of Object.entries(files)) {
		const full = join(dir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "initial"]);
	return git(dir, ["rev-parse", "HEAD"]);
}

function fileUrl(dir: string): string {
	const normalized = dir.replaceAll("\\", "/");
	return normalized.startsWith("/") ? `file://${normalized}` : `file:///${normalized}`;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("blockdiff worktree snapshots (sleep/wake, fencing, policy, errors)", () => {
	test("sleeps on VM A and wakes byte-identically on VM B across modified, untracked, ignored, deleted, executable, symlink, secret-filtered, and unpushed-commit states", async () => {
		const root = makeTempDir("atomic-snap-e2e-");
		const originDir = join(root, "origin.git");
		const vmA = join(root, "vm-a");
		const vmB = join(root, "vm-b");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(originDir, { recursive: true });
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		git(originDir, ["init", "--bare", "-b", "main"]);

		const largeTracked = Buffer.alloc(64 * 1024, 0x41);
		initRepo(vmA, {
			"README.md": "v1\n",
			"bin/tool.sh": "#!/bin/sh\necho hi\n",
			"data/blob.bin": largeTracked,
			"delete-me.txt": "to be deleted\n",
			".gitignore": "build/\n",
		});
		git(vmA, ["remote", "add", "origin", originDir]);
		git(vmA, ["push", "-u", "origin", "main"]);

		// Fresh VM B cloned from origin BEFORE VM A's unpushed commit & edits.
		git(root, ["clone", originDir, vmB]);

		// Make an unpushed local commit on VM A + working tree changes.
		writeFileSync(join(vmA, "committed-local.txt"), "only in unpushed commit\n");
		git(vmA, ["add", "committed-local.txt"]);
		git(vmA, ["commit", "-m", "local unpushed commit"]);

		// Modify large binary file (4 KiB slice), add untracked & ignored files, delete tracked file, add symlink, set exec bit, add secrets.
		const modifiedLarge = Buffer.from(largeTracked);
		modifiedLarge.fill(0x5a, 8192, 12288);
		writeFileSync(join(vmA, "data/blob.bin"), modifiedLarge);
		writeFileSync(join(vmA, "untracked.txt"), "new untracked file\n");
		mkdirSync(join(vmA, "build"), { recursive: true });
		writeFileSync(join(vmA, "build/output.bin"), Buffer.alloc(16 * 1024, 0x33));
		unlinkSync(join(vmA, "delete-me.txt"));
		writeFileSync(join(vmA, "bin/run.sh"), "#!/bin/sh\necho run\n");
		if (process.platform !== "win32") {
			chmodSync(join(vmA, "bin/run.sh"), 0o755);
			symlinkSync("README.md", join(vmA, "readme-link"));
		}
		// Secrets must never be captured and never listed in omitted.
		writeFileSync(join(vmA, ".env"), "SECRET_TOKEN=super-secret\n");
		writeFileSync(join(vmA, "private.pem"), "pem-fixture-content\n");

		const snapshots = {
			enabled: true,
			storage: fileUrl(storeDir),
			chain: "doc-123",
			includeUntracked: true,
			includeIgnored: true,
		};

		const saved = await saveSnapshot({ cwd: vmA, snapshots, agentDir, reason: "release" });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error?.message);
		if (!saved.saved) throw new Error("unreachable");
		assert.equal(saved.chain, "doc-123");
		assert.equal(saved.generation, 1);
		assert.equal(saved.unchanged, false);

		// Second save with no changes takes the unchanged fast-path (0 uploaded bytes, same generation).
		const savedAgain = await saveSnapshot({ cwd: vmA, snapshots, agentDir, reason: "manual" });
		assert.equal(savedAgain.saved, true);
		if (!savedAgain.saved) throw new Error("unreachable");
		assert.equal(savedAgain.unchanged, true);
		assert.equal(savedAgain.uploadedBytes, 0);
		assert.equal(savedAgain.snapshotId, saved.snapshotId);
		assert.equal(savedAgain.generation, 1);

		// snapshotState confirms VM A matches chain head.
		const stateA = await snapshotState({ cwd: vmA, snapshots, agentDir });
		assert.equal(stateA.saved, true);
		assert.equal(stateA.snapshotId, saved.snapshotId);

		// Wake on fresh VM B (receives progress callbacks, restores unpushed commit + exact files, skips secrets).
		const progressEvents: number[] = [];
		const restored = await restoreSnapshot({
			cwd: vmB,
			snapshots,
			agentDir,
			onProgress: (p) => progressEvents.push(p.filesDone),
		});
		assert.equal(restored.status, "restored");
		if (restored.status !== "restored") throw new Error("unreachable");
		assert.equal(restored.snapshotId, saved.snapshotId);
		assert.equal(restored.generation, 2);
		assert.ok(progressEvents.length >= 1);

		assert.equal(readFileSync(join(vmB, "committed-local.txt"), "utf8"), "only in unpushed commit\n");
		assert.deepEqual(readFileSync(join(vmB, "data/blob.bin")), modifiedLarge);
		assert.equal(readFileSync(join(vmB, "untracked.txt"), "utf8"), "new untracked file\n");
		assert.deepEqual(readFileSync(join(vmB, "build/output.bin")), Buffer.alloc(16 * 1024, 0x33));
		assert.equal(existsSync(join(vmB, "delete-me.txt")), false);
		assert.equal(existsSync(join(vmB, ".env")), false, "secret .env must never be captured");
		assert.equal(existsSync(join(vmB, "private.pem")), false, "secret .pem must never be captured");
		if (process.platform !== "win32") {
			assert.equal(readlinkSync(join(vmB, "readme-link")), "README.md");
		}

		// SingleWriterChain fencing: stale VM A (gen 1) must be refused with chain-conflict (`head-advanced`) now that VM B claimed gen 2!
		writeFileSync(join(vmA, "stale-edit.txt"), "from superseded VM A\n");
		const staleSave = await saveSnapshot({ cwd: vmA, snapshots, agentDir, reason: "release" });
		assert.equal(staleSave.saved, false);
		if (staleSave.saved) throw new Error("unreachable");
		assert.equal(staleSave.error?.code, "chain-conflict");
		assert.equal(staleSave.error?.conflict, "head-advanced");
		assert.ok(staleSave.error?.message.includes("woken on another machine"));
		// CLI `--json` and RPC wire encoding carry the exact same `conflict: "head-advanced"` field.
		const staleCliOut: string[] = [];
		const staleCliCode = await runSnapshotsCommand(
			["save", "--storage", fileUrl(storeDir), "--chain", snapshots.chain, "--json"],
			{
				cwd: vmA,
				agentDir,
				env: { ...process.env, ATOMIC_SNAPSHOTS: "1" },
				stdout: (line) => staleCliOut.push(line),
				stderr: () => {},
			},
		);
		assert.equal(staleCliCode, 1);
		const staleCliJson = JSON.parse(staleCliOut.join("\n")) as { error?: { code?: string; conflict?: string } };
		assert.equal(staleCliJson.error?.code, "chain-conflict");
		assert.equal(staleCliJson.error?.conflict, "head-advanced");
		const staleRpc = createRpcErrorResponse("r1", "save_snapshot", staleSave.error!.message, staleSave.error);
		assert.equal(staleRpc.success, false);
		if (staleRpc.success) throw new Error("unreachable");
		assert.equal(staleRpc.errorCode, "snapshot_error");
		if (staleRpc.errorCode === "snapshot_error") {
			assert.equal(staleRpc.errorDetails.conflict, "head-advanced");
		}
		assert.throws(
			() => assertRpcSuccess(staleRpc),
			(err: unknown) => isSnapshotError(err) && err.code === "chain-conflict" && err.conflict === "head-advanced",
		);

		// `newChain: true` MUST still refuse with `head-advanced` when a live head exists in storage!
		const newChainAgainstLive = await saveSnapshot({
			cwd: vmA,
			snapshots,
			newChain: true,
			agentDir,
			reason: "manual",
		});
		assert.equal(newChainAgainstLive.saved, false);
		if (newChainAgainstLive.saved) throw new Error("unreachable");
		assert.equal(newChainAgainstLive.error?.code, "chain-conflict");
		assert.equal(newChainAgainstLive.error?.conflict, "head-advanced");

		// VM B (owner of gen 2) can save cleanly and advances to gen 3.
		writeFileSync(join(vmB, "vm-b-edit.txt"), "from VM B\n");
		const saveB = await saveSnapshot({ cwd: vmB, snapshots, agentDir, reason: "turn-end" });
		assert.equal(saveB.saved, true);
		if (!saveB.saved) throw new Error("unreachable");
		assert.equal(saveB.generation, 3);
	});

	test("enforces SavedImpliesDurable (changed-during-save), NeverSavedFromTornRestore (restore-incomplete), and kept own-work", async () => {
		const root = makeTempDir("atomic-snap-invariants-");
		const vmA = join(root, "vm-a");
		const vmB = join(root, "vm-b");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		initRepo(vmA, { "app.txt": "initial\n" });
		git(root, ["clone", vmA, vmB]);

		const snapshots = { enabled: true, storage: fileUrl(storeDir), chain: "inv-chain" };

		// 1. Write during blob upload triggers changed-during-save and does NOT advance head.
		writeFileSync(join(vmA, "app.txt"), "version-1\n");
		const tornSave = await saveSnapshotInternal({
			cwd: vmA,
			snapshots,
			agentDir,
			onAfterBlobUpload: () => {
				writeFileSync(join(vmA, "app.txt"), "mutated-during-upload\n");
			},
		});
		assert.equal(tornSave.saved, false);
		if (tornSave.saved) throw new Error("unreachable");
		assert.equal(tornSave.error?.code, "changed-during-save");

		// Now save cleanly without concurrent mutation.
		const cleanSave = await saveSnapshot({ cwd: vmA, snapshots, agentDir });
		assert.equal(cleanSave.saved, true);

		// 2. Unsaved local edits on VM B are kept instead of overwritten.
		writeFileSync(join(vmB, "app.txt"), "unsaved-local-work-on-b\n");
		const kept = await restoreSnapshot({ cwd: vmB, snapshots, agentDir });
		assert.equal(kept.status, "kept");
		if (kept.status === "kept") assert.equal(kept.why, "own-work");
		assert.equal(readFileSync(join(vmB, "app.txt"), "utf8"), "unsaved-local-work-on-b\n");

		// Clean VM B, then simulate a crash midway through restore (leaves restore marker).
		git(vmB, ["checkout", "--", "app.txt"]);
		const crashed = await restoreSnapshotInternal({
			cwd: vmB,
			snapshots,
			agentDir,
			onAfterMarkerWritten: () => {
				throw new Error("simulated crash after wake marker");
			},
		});
		assert.equal(crashed.status, "conversation-only");
		if (crashed.status === "conversation-only") {
			assert.equal(crashed.why, "error");
			assert.ok(crashed.message.includes("simulated crash after wake marker"));
		}

		// While the restore marker exists, save MUST refuse with restore-incomplete.
		const refusedSave = await saveSnapshot({ cwd: vmB, snapshots, agentDir });
		assert.equal(refusedSave.saved, false);
		if (refusedSave.saved) throw new Error("unreachable");
		assert.equal(refusedSave.error?.code, "restore-incomplete");

		// Re-running restore clears the marker and restores cleanly; then save succeeds.
		const recovered = await restoreSnapshot({ cwd: vmB, snapshots, agentDir });
		assert.equal(recovered.status, "restored");
		assert.equal(readFileSync(join(vmB, "app.txt"), "utf8"), "mutated-during-upload\n");
		const postRecoverSave = await saveSnapshot({ cwd: vmB, snapshots, agentDir });
		assert.equal(postRecoverSave.saved, true);
	});

	test("saves partially on over-cap files with omitted provenance, reports FIFOs and hard links in notPreserved, fails on unreadable files, and refuses corrupt objects", async () => {
		const root = makeTempDir("atomic-snap-caps-");
		const repo = join(root, "repo");
		const vmB = join(root, "vm-b");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		initRepo(repo, { "a.txt": "base\n" });
		git(root, ["clone", repo, vmB]);

		// 1. P-B2: An untracked file exceeding maxFileBytes MUST NOT block saving everything else.
		writeFileSync(join(repo, "a.txt"), "kept-change\n");
		writeFileSync(join(repo, "good.txt"), "small-untracked\n");
		writeFileSync(join(repo, "big.bin"), Buffer.alloc(4096, 0x77));
		const partialSave = await saveSnapshot({
			cwd: repo,
			agentDir,
			snapshots: {
				enabled: true,
				storage: fileUrl(storeDir),
				chain: "cap-chain",
				maxFileBytes: 1024,
			},
		});
		assert.equal(partialSave.saved, true);
		if (!partialSave.saved) throw new Error("unreachable");
		assert.equal(partialSave.partial, true);
		assert.equal(partialSave.generation, 1);
		assert.equal(partialSave.omitted.length, 1);
		assert.equal(partialSave.omitted[0]!.reason, "over-file-cap");
		assert.equal(partialSave.omitted[0]!.path, "big.bin");
		assert.equal(partialSave.omitted[0]!.bytes, 4096);
		assert.match(partialSave.omitted[0]!.message ?? "", /^over snapshots\.maxFileBytes \(1\.0 KiB, sdk\)$/);

		// `snapshotState` on a worktree whose only difference is the over-cap file reports saved: true, partial: true.
		const partialState = await snapshotState({
			cwd: repo,
			agentDir,
			snapshots: {
				enabled: true,
				storage: fileUrl(storeDir),
				chain: "cap-chain",
				maxFileBytes: 1024,
			},
		});
		assert.equal(partialState.saved, true);
		if (!partialState.saved) throw new Error("unreachable");
		assert.equal(partialState.partial, true);
		assert.equal(partialState.omitted?.length, 1);
		assert.equal(partialState.omitted?.[0]?.path, "big.bin");

		// CLI `atomic snapshots status` prints the omitted file + cap setting + exclude hint plainly.
		const statusLines: string[] = [];
		const stCode = await runSnapshotsCommand(["status", "--storage", fileUrl(storeDir), "--chain", "cap-chain"], {
			cwd: repo,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS: "1" },
			stdout: (line) => statusLines.push(line),
			stderr: () => {},
		});
		assert.equal(stCode, 0);
		assert.match(statusLines.join("\n"), /big\.bin/);
		assert.match(statusLines.join("\n"), /snapshots\.maxFileBytes/);
		assert.match(statusLines.join("\n"), /snapshots\.exclude/);

		// Restore on VM B gets a.txt + good.txt byte-identically and surfaces the exact same `omitted` list.
		const wokePartial = await restoreSnapshot({
			cwd: vmB,
			agentDir,
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "cap-chain" },
		});
		assert.equal(wokePartial.status, "restored");
		if (wokePartial.status !== "restored") throw new Error("unreachable");
		assert.equal(readFileSync(join(vmB, "a.txt"), "utf8"), "kept-change\n");
		assert.equal(readFileSync(join(vmB, "good.txt"), "utf8"), "small-untracked\n");
		assert.equal(existsSync(join(vmB, "big.bin")), false);
		assert.equal(wokePartial.omitted.length, 1);
		assert.equal(wokePartial.omitted[0]!.reason, "over-file-cap");
		assert.equal(wokePartial.omitted[0]!.path, "big.bin");

		// Cumulative maxSnapshotBytes cap also saves partially with `over-snapshot-cap`.
		writeFileSync(join(vmB, "chunk1.bin"), Buffer.alloc(600, 0x11));
		writeFileSync(join(vmB, "chunk2.bin"), Buffer.alloc(600, 0x22));
		const snapCapSave = await saveSnapshot({
			cwd: vmB,
			agentDir,
			snapshots: {
				enabled: true,
				storage: fileUrl(storeDir),
				chain: "cap-chain",
				maxSnapshotBytes: 700,
			},
		});
		assert.equal(snapCapSave.saved, true);
		if (!snapCapSave.saved) throw new Error("unreachable");
		assert.equal(snapCapSave.partial, true);
		assert.ok(snapCapSave.omitted.some((item) => item.reason === "over-snapshot-cap"));

		// 2. P-B1: Hard links AND FIFOs are reported in `notPreserved` and do NOT block saved!
		unlinkSync(join(vmB, "chunk1.bin"));
		unlinkSync(join(vmB, "chunk2.bin"));
		writeFileSync(join(vmB, "hl-1.txt"), "hardlinked content\n");
		let fifoCreated = false;
		if (process.platform !== "win32") {
			linkSync(join(vmB, "hl-1.txt"), join(vmB, "hl-2.txt"));
			const mkfifoRes = spawnSync("mkfifo", [join(vmB, "ipc.fifo")], { stdio: "ignore" });
			fifoCreated = mkfifoRes.status === 0;
		}
		const savedSpecials = await saveSnapshot({
			cwd: vmB,
			agentDir,
			snapshots: {
				enabled: true,
				storage: fileUrl(storeDir),
				chain: "cap-chain",
			},
		});
		assert.equal(savedSpecials.saved, true);
		if (!savedSpecials.saved) throw new Error("unreachable");
		assert.equal(savedSpecials.partial, false);
		assert.deepEqual(savedSpecials.omitted, []);
		if (process.platform !== "win32") {
			assert.ok(savedSpecials.notPreserved.some((item) => item.kind === "hard-link"));
			if (fifoCreated) {
				assert.ok(
					savedSpecials.notPreserved.some((item) => item.kind === "fifo" && item.path === "ipc.fifo"),
					`expected FIFO in notPreserved, got ${JSON.stringify(savedSpecials.notPreserved)}`,
				);
			}
		}

		// Restoring into a fresh clone also reports the FIFO in `notPreserved`.
		const vmC = join(root, "vm-c");
		git(root, ["clone", repo, vmC]);
		const wokeSpecials = await restoreSnapshot({
			cwd: vmC,
			agentDir,
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "cap-chain" },
		});
		assert.equal(wokeSpecials.status, "restored");
		if (wokeSpecials.status === "restored" && fifoCreated) {
			assert.ok(wokeSpecials.notPreserved.some((item) => item.kind === "fifo" && item.path === "ipc.fifo"));
		}

		// 3. Blocking omission (unreadable file, non-root Unix) still fails with `saved: false`.
		if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
			const unreadable = join(vmC, "unreadable.txt");
			writeFileSync(unreadable, "secret-perms\n");
			chmodSync(unreadable, 0o000);
			try {
				const blocked = await saveSnapshot({
					cwd: vmC,
					agentDir,
					snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "cap-chain" },
				});
				assert.equal(blocked.saved, false);
				if (blocked.saved) throw new Error("unreachable");
				assert.ok(blocked.omitted.some((item) => item.path === "unreadable.txt"));
			} finally {
				chmodSync(unreadable, 0o600);
				unlinkSync(unreadable);
			}
		}

		// 4. Corrupt one stored data object -> restoreSnapshot refuses with corrupt before overwriting VM D.
		const vmD = join(root, "vm-d");
		git(root, ["clone", repo, vmD]);
		const dataDir = join(storeDir, "data", "sha256");
		const { readdirSync } = await import("node:fs");
		for (const shard of readdirSync(dataDir)) {
			const shardDir = join(dataDir, shard);
			for (const file of readdirSync(shardDir)) {
				writeFileSync(join(shardDir, file), Buffer.from("corrupted-bytes"));
			}
		}
		await assert.rejects(
			() =>
				restoreSnapshot({
					cwd: vmD,
					agentDir,
					snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "cap-chain" },
				}),
			(err: unknown) => isSnapshotError(err) && err.code === "corrupt",
		);
	});

	test("exposes CLI save/status, removes move-snapshot-chunks, sanitizes remotes, checks cross-OS names, and wires createAgentSession", async () => {
		const root = makeTempDir("atomic-snap-cli-");
		const repo = join(root, "repo");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		initRepo(repo, { "main.ts": "export const x = 1;\n" });
		writeFileSync(join(repo, "main.ts"), "export const x = 2;\n");

		// CLI `atomic snapshots save` prints `saved <id>` when durable.
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(["save", "--storage", fileUrl(storeDir), "--chain", "cli-chain"], {
			cwd: repo,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS: "1" },
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});
		assert.equal(code, 0, err.join("\n"));
		assert.match(
			out.join("\n"),
			/^saved snap-[0-9a-f]{32} on chain cli-chain \(restore elsewhere with: atomic snapshots restore --chain cli-chain\)$/u,
		);

		// CLI `atomic snapshots status --json` includes availableEngine, fsType, lowercase provenance, and last.
		const statusOut: string[] = [];
		const statusCode = await runSnapshotsCommand(
			["status", "--json", "--storage", fileUrl(storeDir), "--chain", "cli-chain"],
			{
				cwd: repo,
				agentDir,
				env: { ...process.env, ATOMIC_SNAPSHOTS: "1" },
				stdout: (line) => statusOut.push(line),
				stderr: (line) => err.push(line),
			},
		);
		assert.equal(statusCode, 0);
		const parsedStatus = JSON.parse(statusOut.join("\n")) as {
			enabled: boolean;
			source: string;
			storageSource: string;
			chain: string | null;
			chainSource: string;
			availableEngine?: string;
			maxFileBytes?: number;
			maxFileBytesSource?: string;
			last?: { snapshotId: string; generation: number };
		};
		assert.equal(parsedStatus.enabled, true);
		assert.equal(parsedStatus.source, "env");
		assert.equal(parsedStatus.storageSource, "cli");
		assert.equal(parsedStatus.chain, "cli-chain");
		assert.equal(parsedStatus.chainSource, "cli");
		assert.ok(parsedStatus.availableEngine);
		assert.equal(parsedStatus.maxFileBytes, 50 * 1024 * 1024);
		assert.equal(parsedStatus.maxFileBytesSource, "default");
		assert.equal(parsedStatus.last?.generation, 1);

		// CLI `atomic snapshots restore --into <clone>` wakes the saved snapshot cleanly on another path.
		const restoredClone = join(root, "restored-clone");
		git(root, ["clone", repo, restoredClone]);
		const restoreOut: string[] = [];
		const restoreErr: string[] = [];
		const restoreCode = await runSnapshotsCommand(
			["restore", "--storage", fileUrl(storeDir), "--chain", "cli-chain", "--into", restoredClone, "--json"],
			{
				cwd: root,
				agentDir,
				env: { ...process.env, ATOMIC_SNAPSHOTS: "1" },
				stdout: (line) => restoreOut.push(line),
				stderr: (line) => restoreErr.push(line),
			},
		);
		assert.equal(restoreCode, 0, restoreErr.join("\n"));
		const parsedRestore = JSON.parse(restoreOut.join("\n")) as { status: string; chain: string; generation: number };
		assert.equal(parsedRestore.status, "restored");
		assert.equal(parsedRestore.chain, "cli-chain");
		assert.equal(readFileSync(join(restoredClone, "main.ts"), "utf8"), "export const x = 2;\n");

		// `snapshotStatus` uses lowercase provenance ("sdk", "default", ...) matching RPC and CLI --json.
		const sdkStatus = await snapshotStatus({
			cwd: repo,
			agentDir,
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "cli-chain" },
		});
		assert.equal(sdkStatus.enabled, true);
		assert.equal(sdkStatus.source, "sdk");
		assert.equal(sdkStatus.storageSource, "sdk");
		assert.equal(sdkStatus.chain, "cli-chain");
		assert.equal(sdkStatus.chainSource, "sdk");
		assert.equal(sdkStatus.maxFileBytesSource, "default");
		assert.equal(sdkStatus.last?.generation, 1);

		// `atomic storage move-snapshot-chunks` is removed with a clear pointer to `atomic snapshots`.
		const storageErr: string[] = [];
		const storageExit = await runStorageCommand(["move-snapshot-chunks", "foo.sqlite"], {
			cwd: repo,
			agentDir,
			error: (line) => storageErr.push(line),
		});
		assert.equal(storageExit, 1);
		assert.ok(storageErr.join("\n").includes("removed in 0.11.0"));
		assert.ok(storageErr.join("\n").includes("snapshots collect"));

		// Remote credential sanitization + cross-OS helpers.
		assert.equal(
			sanitizeRemoteUrl("https://x-access-token:ghs_secret123@github.com/org/repo.git?token=abc"),
			"https://github.com/org/repo.git",
		);
		assert.equal(windowsPathIncompatibility("src/CON.txt"), "windows-reserved-name");
		assert.equal(windowsPathIncompatibility("dir/trailing."), "windows-trailing-dot-or-space");
		assert.equal(windowsPathIncompatibility("src/normal.ts"), undefined);
		assert.deepEqual([...findCaseInsensitiveCollisions(["README.md", "readme.md", "index.ts"])].sort(), [
			"README.md",
			"readme.md",
		]);

		// createAgentSession returns snapshotRestore and exposes session.snapshots + session.close().
		const created = await createAgentSession({
			cwd: repo,
			agentDir,
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			snapshots: { enabled: false },
		});
		assert.equal(created.snapshotRestore?.status, "conversation-only");
		if (created.snapshotRestore?.status === "conversation-only") {
			assert.equal(created.snapshotRestore.why, "snapshots-off");
		}
		assert.equal(typeof created.session.snapshots.save, "function");
		assert.equal(typeof created.session.snapshots.status, "function");
		assert.equal(typeof created.session.snapshots.state, "function");
		assert.equal(await created.session.close({ snapshots: "skip" }), undefined);
	});

	test("mints a per-worktree chain on zero-config save, restores after moving the worktree, refuses fresh clones without --chain, honors host chain over marker and sessionId, and reports snapshotState without throwing", async () => {
		const root = makeTempDir("atomic-snap-chain-contract-");
		const vmA = join(root, "vm-a");
		const vmAMoved = join(root, "vm-a-moved-elsewhere");
		const freshClone = join(root, "fresh-clone");
		const vmB = join(root, "vm-b");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		initRepo(vmA, { "notes.txt": "initial\n" });
		git(root, ["clone", vmA, freshClone]);
		git(root, ["clone", vmA, vmB]);

		// 1. Zero-config standalone CLI save mints a random per-worktree chain `wt-<hex>`, prints it on save and in status.
		writeFileSync(join(vmA, "notes.txt"), "zero-config-saved\n");
		const saveOut: string[] = [];
		const saveErr: string[] = [];
		const saveCode = await runSnapshotsCommand(["save", "--storage", fileUrl(storeDir)], {
			cwd: vmA,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_CHAIN: "" },
			stdout: (line) => saveOut.push(line),
			stderr: (line) => saveErr.push(line),
		});
		assert.equal(saveCode, 0, saveErr.join("\n"));
		const match = saveOut
			.join("\n")
			.match(
				/^saved (snap-[0-9a-f]{32}) on chain (wt-[0-9a-f]{16}) \(restore elsewhere with: atomic snapshots restore --chain (wt-[0-9a-f]{16})\)$/u,
			);
		assert.ok(match, `unexpected save output: ${saveOut.join("\n")}`);
		const mintedChain = match[2]!;
		assert.equal(match[3], mintedChain);

		// `atomic snapshots status` prints the minted chain in the source worktree.
		const statusOut: string[] = [];
		const statusCode = await runSnapshotsCommand(["status", "--json", "--storage", fileUrl(storeDir)], {
			cwd: vmA,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_CHAIN: "" },
			stdout: (line) => statusOut.push(line),
			stderr: () => {},
		});
		assert.equal(statusCode, 0);
		const statusJson = JSON.parse(statusOut.join("\n")) as { chain: string | null; last?: { generation: number } };
		assert.equal(statusJson.chain, mintedChain);
		assert.equal(statusJson.last?.generation, 1);

		// 2. Restore in that same worktree AFTER moving it to a brand-new path needs NO --chain flag!
		renameSync(vmA, vmAMoved);
		// Reset the worktree to clean HEAD (still keeping `.git/atomic-snapshot-chain.json`) then restore with no flag.
		git(vmAMoved, ["checkout", "--", "notes.txt"]);
		assert.equal(readFileSync(join(vmAMoved, "notes.txt"), "utf8"), "initial\n");
		// Rewrite the marker to an older treeDigest? Actually checkout reset changed the file so `notes.txt` differs from marker,
		// so remove the file change? Wait: clean HEAD has changedPaths.length === 0, so restore checks `hasLocalEdits === false` and restores!
		const movedRestore = await restoreSnapshot({
			cwd: vmAMoved,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir) },
		});
		assert.equal(movedRestore.status, "restored");
		if (movedRestore.status === "restored") {
			assert.equal(movedRestore.chain, mintedChain);
		}
		assert.equal(readFileSync(join(vmAMoved, "notes.txt"), "utf8"), "zero-config-saved\n");

		// 3. Fresh clone with NO marker and NO chain configured MUST refuse (never silently return `none`, never suggest global `snapshots.chain`).
		const freshRefusal = await restoreSnapshot({
			cwd: freshClone,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir) },
		});
		assert.equal(freshRefusal.status, "conversation-only");
		if (freshRefusal.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(freshRefusal.why, "error");
		assert.equal(freshRefusal.error?.code, "no-chain");
		assert.match(freshRefusal.error?.message ?? "", /--chain <id>/);
		assert.match(freshRefusal.error?.message ?? "", /snapshots status|snapshots save/);
		assert.doesNotMatch(freshRefusal.error?.message ?? "", /Set snapshots\.chain/);

		// SnapshotError.toJSON() preserves `message` when serialized for RPC events.
		const serialized = JSON.parse(JSON.stringify({ type: "snapshot_restored", report: freshRefusal })) as {
			report: { error: { code: string; message: string; retryable: boolean; name: string } };
		};
		assert.equal(serialized.report.error.code, "no-chain");
		assert.match(serialized.report.error.message, /--chain <id>/);
		assert.equal(serialized.report.error.retryable, false);

		// Passing the printed mintedChain restores cleanly into the fresh clone!
		const freshRestored = await restoreSnapshot({
			cwd: freshClone,
			chain: mintedChain,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir) },
		});
		assert.equal(freshRestored.status, "restored");
		assert.equal(readFileSync(join(freshClone, "notes.txt"), "utf8"), "zero-config-saved\n");

		// 4. snapshotState returns a report instead of throwing on snapshots-off and fresh clone with no chain.
		const offState = await snapshotState({
			cwd: vmAMoved,
			agentDir,
			env: {},
			snapshots: { enabled: false },
		});
		assert.equal(offState.saved, false);
		if (offState.saved) throw new Error("unreachable");
		assert.equal(offState.error?.code, "snapshots-off");

		const noChainState = await snapshotState({
			cwd: vmB,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir) },
		});
		assert.equal(noChainState.saved, false);
		if (noChainState.saved) throw new Error("unreachable");
		assert.equal(noChainState.error?.code, "no-chain");

		// 4b. P-B3 & P-B4: switching to a different storage prefix where head is missing MUST NOT reset silently;
		// it refuses with `chain-conflict` naming `--new-chain`, `newChain: true`, and the marker path.
		// Passing `--new-chain` (without --chain) mints a fresh chain id, rewrites the marker, and prints the new id;
		// human `atomic snapshots status` shows the engine actually used on the last snapshot.
		const storeDir2 = join(root, "store-2");
		mkdirSync(storeDir2, { recursive: true });
		const movedStoreRefused = await saveSnapshot({
			cwd: vmAMoved,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir2) },
		});
		assert.equal(movedStoreRefused.saved, false);
		if (movedStoreRefused.saved) throw new Error("unreachable");
		assert.equal(movedStoreRefused.error?.code, "chain-conflict");
		assert.equal(movedStoreRefused.error?.conflict, "head-missing");
		assert.match(movedStoreRefused.error?.message ?? "", /--new-chain/);
		assert.match(movedStoreRefused.error?.message ?? "", /newChain: true/);
		assert.match(movedStoreRefused.error?.message ?? "", /atomic-snapshot-chain\.json/);

		// CLI `--json` and RPC wire encoding carry the exact same `conflict: "head-missing"` field.
		const missingCliOut: string[] = [];
		const missingCliCode = await runSnapshotsCommand(["save", "--storage", fileUrl(storeDir2), "--json"], {
			cwd: vmAMoved,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_CHAIN: "" },
			stdout: (line) => missingCliOut.push(line),
			stderr: () => {},
		});
		assert.equal(missingCliCode, 1);
		const missingCliJson = JSON.parse(missingCliOut.join("\n")) as { error?: { code?: string; conflict?: string } };
		assert.equal(missingCliJson.error?.code, "chain-conflict");
		assert.equal(missingCliJson.error?.conflict, "head-missing");
		const missingRpc = createRpcErrorResponse(
			"r2",
			"save_snapshot",
			movedStoreRefused.error!.message,
			movedStoreRefused.error,
		);
		assert.equal(missingRpc.success, false);
		if (missingRpc.success) throw new Error("unreachable");
		assert.equal(missingRpc.errorCode, "snapshot_error");
		if (missingRpc.errorCode === "snapshot_error") {
			assert.equal(missingRpc.errorDetails.conflict, "head-missing");
		}
		assert.throws(
			() => assertRpcSuccess(missingRpc),
			(err: unknown) => isSnapshotError(err) && err.code === "chain-conflict" && err.conflict === "head-missing",
		);

		// CLI `--new-chain` without `--chain` mints a brand-new random `wt-...` chain id and prints it.
		const resetOut: string[] = [];
		const resetCode = await runSnapshotsCommand(["save", "--storage", fileUrl(storeDir2), "--new-chain"], {
			cwd: vmAMoved,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_CHAIN: "" },
			stdout: (line) => resetOut.push(line),
			stderr: () => {},
		});
		assert.equal(resetCode, 0);
		const resetMatch = resetOut.join("\n").match(/^saved snap-[0-9a-f]{32} on chain (wt-[0-9a-f]{16})/u);
		assert.ok(resetMatch, `unexpected --new-chain output: ${resetOut.join("\n")}`);
		const freshMintedChain = resetMatch[1]!;
		assert.notEqual(freshMintedChain, mintedChain);

		const humanStatusLines: string[] = [];
		const humanStatusCode = await runSnapshotsCommand(["status", "--storage", fileUrl(storeDir2)], {
			cwd: vmAMoved,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_CHAIN: "" },
			stdout: (line) => humanStatusLines.push(line),
			stderr: () => {},
		});
		assert.equal(humanStatusCode, 0);
		assert.match(humanStatusLines.join("\n"), /Last snapshot: snap-.*engine content/);

		// Wiping the ENTIRE store (heads + manifests + data) + saving with host-set ATOMIC_SNAPSHOTS_CHAIN + `newChain: true`
		// keeps the host chain name, re-uploads every missing blob, and wakes cleanly on another VM!
		const hostEnvStore = join(root, "host-env-store");
		mkdirSync(hostEnvStore, { recursive: true });
		const hostVmA = join(root, "host-vm-a");
		const hostVmB = join(root, "host-vm-b");
		git(root, ["clone", vmAMoved, hostVmA]);
		git(root, ["clone", vmAMoved, hostVmB]);
		writeFileSync(join(hostVmA, "notes.txt"), "host-planner-v1\n");
		const hostSave1 = await saveSnapshot({
			cwd: hostVmA,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS_CHAIN: "planner-99" },
			snapshots: { enabled: true, storage: fileUrl(hostEnvStore) },
		});
		assert.equal(hostSave1.saved, true);
		if (!hostSave1.saved) throw new Error("unreachable");
		assert.equal(hostSave1.chain, "planner-99");
		assert.equal(hostSave1.generation, 1);

		// Wipe ENTIRE storage directory (both heads and blobs!).
		rmSync(hostEnvStore, { recursive: true, force: true });
		mkdirSync(hostEnvStore, { recursive: true });
		const afterWipe = await saveSnapshot({
			cwd: hostVmA,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS_CHAIN: "planner-99" },
			snapshots: { enabled: true, storage: fileUrl(hostEnvStore) },
		});
		assert.equal(afterWipe.saved, false);
		if (afterWipe.saved) throw new Error("unreachable");
		assert.equal(afterWipe.error?.code, "chain-conflict");
		assert.equal(afterWipe.error?.conflict, "head-missing");

		// Recover with newChain: true -> keeps "planner-99", re-uploads every blob, and wakes cleanly on hostVmB.
		const hostSaveRecovered = await saveSnapshot({
			cwd: hostVmA,
			newChain: true,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS_CHAIN: "planner-99" },
			snapshots: { enabled: true, storage: fileUrl(hostEnvStore) },
		});
		assert.equal(hostSaveRecovered.saved, true);
		if (!hostSaveRecovered.saved) throw new Error("unreachable");
		assert.equal(hostSaveRecovered.chain, "planner-99");
		assert.equal(hostSaveRecovered.generation, 1);

		// Fencing ABA protection: wipe again, let fresh hostVmB start gen 1 on "planner-99", then stale hostVmA
		// (whose marker ALSO says gen 1, but with an older snapshotId!) MUST be refused with `head-advanced`!
		rmSync(hostEnvStore, { recursive: true, force: true });
		mkdirSync(hostEnvStore, { recursive: true });
		writeFileSync(join(hostVmB, "notes.txt"), "vm-b-fresh-gen-1\n");
		const vmBFreshGen1 = await saveSnapshot({
			cwd: hostVmB,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS_CHAIN: "planner-99" },
			snapshots: { enabled: true, storage: fileUrl(hostEnvStore) },
		});
		assert.equal(vmBFreshGen1.saved, true);
		if (!vmBFreshGen1.saved) throw new Error("unreachable");
		assert.equal(vmBFreshGen1.generation, 1);
		assert.notEqual(vmBFreshGen1.snapshotId, hostSaveRecovered.snapshotId);

		writeFileSync(join(hostVmA, "notes.txt"), "stale-aba-overwrite\n");
		const abaRefused = await saveSnapshot({
			cwd: hostVmA,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS_CHAIN: "planner-99" },
			snapshots: { enabled: true, storage: fileUrl(hostEnvStore) },
		});
		assert.equal(abaRefused.saved, false);
		if (abaRefused.saved) throw new Error("unreachable");
		assert.equal(abaRefused.error?.code, "chain-conflict");
		assert.equal(abaRefused.error?.conflict, "head-advanced");

		// Verify hostVmB's gen 1 snapshot is completely intact by restoring into a fresh VM C.
		const hostVmC = join(root, "host-vm-c");
		git(root, ["clone", vmAMoved, hostVmC]);
		const wokeC = await restoreSnapshot({
			cwd: hostVmC,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS_CHAIN: "planner-99" },
			snapshots: { enabled: true, storage: fileUrl(hostEnvStore) },
		});
		assert.equal(wokeC.status, "restored");
		assert.equal(readFileSync(join(hostVmC, "notes.txt"), "utf8"), "vm-b-fresh-gen-1\n");

		// Deleting head on storeDir2 + saving with SDK `newChain: true` on the explicit chain recovers at generation 1.
		rmSync(join(storeDir2, "heads"), { recursive: true, force: true });
		const sdkReset = await saveSnapshot({
			cwd: vmAMoved,
			chain: freshMintedChain,
			newChain: true,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir2) },
		});
		assert.equal(sdkReset.saved, true);
		if (!sdkReset.saved) throw new Error("unreachable");
		assert.equal(sdkReset.generation, 1);

		// 5. Host chain precedence: ATOMIC_SNAPSHOTS_CHAIN wins over BOTH sessionId AND any existing worktree marker!
		// First save on a host-chosen chain `"doc-chain-42"` from vmAMoved (which already has a `wt-...` marker!).
		writeFileSync(join(vmAMoved, "notes.txt"), "saved-from-host-chain\n");
		const savedOnHostChain = await saveSnapshot({
			cwd: vmAMoved,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS_CHAIN: "doc-chain-42" },
			snapshots: { enabled: true, storage: fileUrl(storeDir) },
		});
		assert.equal(savedOnHostChain.saved, true);
		if (!savedOnHostChain.saved) throw new Error("unreachable");
		assert.equal(savedOnHostChain.chain, "doc-chain-42");

		const prevEnvChain = process.env.ATOMIC_SNAPSHOTS_CHAIN;
		process.env.ATOMIC_SNAPSHOTS_CHAIN = "doc-chain-42";
		try {
			const woke = await createAgentSession({
				cwd: vmB,
				agentDir,
				noTools: "all",
				builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
				snapshots: { enabled: true, storage: fileUrl(storeDir) },
			});
			try {
				assert.equal(woke.snapshotRestore?.status, "restored");
				if (woke.snapshotRestore?.status === "restored") {
					assert.equal(woke.snapshotRestore.chain, "doc-chain-42");
				}
				assert.equal(readFileSync(join(vmB, "notes.txt"), "utf8"), "saved-from-host-chain\n");

				const st = await woke.session.snapshots.status();
				assert.equal(st.chain, "doc-chain-42");
				assert.equal(st.chainSource, "env");
				assert.equal(st.source, "sdk");

				const stateBeforeEdit = await woke.session.snapshots.state();
				assert.equal(stateBeforeEdit.saved, true);
				assert.equal(stateBeforeEdit.chain, "doc-chain-42");

				writeFileSync(join(vmB, "notes.txt"), "edited-in-session-on-vm-b\n");
				const closedReport = await woke.session.close({ snapshots: "save" });
				assert.ok(closedReport?.saved);
				if (closedReport?.saved) {
					assert.equal(closedReport.chain, "doc-chain-42");
					assert.equal(closedReport.generation, 3);
				}
			} catch (err) {
				await woke.session.close({ snapshots: "skip" });
				throw err;
			}
		} finally {
			if (prevEnvChain === undefined) delete process.env.ATOMIC_SNAPSHOTS_CHAIN;
			else process.env.ATOMIC_SNAPSHOTS_CHAIN = prevEnvChain;
		}
	});

	test("uses metadata-only reflink diffing on loopback XFS when ATOMIC_BLOCKDIFF_XFS_DIR is set", async () => {
		const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
		if (!xfsRoot) return;
		mkdirSync(xfsRoot, { recursive: true });
		const root = makeTempDir("atomic-snap-xfs-", xfsRoot);
		const vmA = join(root, "vm-a");
		const vmB = join(root, "vm-b");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const big = Buffer.alloc(2 * 1024 * 1024, 0x31);
		initRepo(vmA, { "artifact.bin": big });
		git(root, ["clone", vmA, vmB]);

		const snapshots = { enabled: true, storage: fileUrl(storeDir), chain: "xfs-chain" };
		const mod1 = Buffer.from(big);
		mod1.fill(0x99, 4096, 8192);
		writeFileSync(join(vmA, "artifact.bin"), mod1);
		const s1 = await saveSnapshot({ cwd: vmA, snapshots, agentDir });
		assert.equal(s1.saved, true);

		const w1 = await restoreSnapshot({ cwd: vmB, snapshots, agentDir });
		assert.equal(w1.status, "restored");
		assert.deepEqual(readFileSync(join(vmB, "artifact.bin")), mod1);

		// After wake on XFS, artifact.bin shares CoW extents with the materialized base blob, so editing 4 KiB
		// and saving again hits metadata-only!
		const fd = await import("node:fs/promises").then((m) => m.open(join(vmB, "artifact.bin"), "r+"));
		try {
			await fd.write(Buffer.alloc(4096, 0xaa), 0, 4096, 16384);
			await fd.sync();
		} finally {
			await fd.close();
		}
		const s2 = await saveSnapshot({ cwd: vmB, snapshots, agentDir });
		assert.equal(s2.saved, true);
		if (!s2.saved) throw new Error("unreachable");
		assert.equal(s2.engine, "metadata-only");
	});

	test("does not bundle published history on shallow tag clones or detached FETCH_HEAD checkouts, bundles only delta commits, and still bundles local-only tagged commits", async () => {
		const root = makeTempDir("atomic-snap-tag-bundle-");
		const originBare = join(root, "origin.git");
		const seed = join(root, "seed");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		git(root, ["init", "--bare", originBare]);
		// Put a 512 KiB high-entropy asset in the published history so any full-history bundle is > 500 KiB.
		const bigAsset = Buffer.alloc(512 * 1024);
		for (let i = 0; i < bigAsset.length; i += 1) bigAsset[i] = (i * 31 + (i >> 7)) & 0xff;
		initRepo(seed, { "index.ts": "export const v = 0;\n", "asset.bin": bigAsset });
		git(seed, ["remote", "add", "origin", fileUrl(originBare)]);
		git(seed, ["tag", "-a", "v0.9.0", "-m", "v0.9.0"]);
		writeFileSync(join(seed, "index.ts"), "export const v = 1;\n");
		git(seed, ["add", "index.ts"]);
		git(seed, ["commit", "-m", "release v1.0.0"]);
		git(seed, ["tag", "-a", "v1.0.0", "-m", "v1.0.0"]);
		git(seed, ["push", "origin", "HEAD:main", "--tags"]);
		const v1Oid = git(seed, ["rev-parse", "HEAD"]);

		// 1. Shallow tag clone (`git clone --depth 2 -b v1.0.0`, detached HEAD, zero refs/remotes/*):
		// a 1-line edit MUST upload zero bundle (< 8 KiB, NOT 512 KiB!) and restore cleanly onto BOTH v1.0.0 and older v0.9.0 clones.
		const tagVmA = join(root, "tag-vm-a");
		const tagVmB = join(root, "tag-vm-b");
		const olderVmC = join(root, "older-vm-c");
		git(root, ["clone", "--depth", "2", "-b", "v1.0.0", fileUrl(originBare), tagVmA]);
		git(root, ["clone", "--depth", "2", "-b", "v1.0.0", fileUrl(originBare), tagVmB]);
		git(root, ["clone", "--depth", "1", "-b", "v0.9.0", fileUrl(originBare), olderVmC]);
		writeFileSync(join(tagVmA, "index.ts"), "export const v = 1;\n// edited\n");

		const tagSave = await saveSnapshot({
			cwd: tagVmA,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "tag-chain" },
		});
		assert.equal(tagSave.saved, true);
		if (!tagSave.saved) throw new Error("unreachable");
		assert.ok(
			tagSave.uploadedBytes < 8192,
			`expected no shallow-history bundle on published tag checkout, got ${tagSave.uploadedBytes} bytes`,
		);
		const manifestPath = join(storeDir, "manifests", `${tagSave.snapshotId}.json`);
		const savedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			bundle?: unknown;
			baseRef?: string;
		};
		assert.equal(savedManifest.bundle, undefined, "published tag checkout must omit bundle from manifest");
		assert.equal(savedManifest.baseRef, "refs/tags/v1.0.0");

		// Restore onto older v0.9.0 clone succeeds via baseRef without needing a bundle.
		const wokeOlder = await restoreSnapshot({
			cwd: olderVmC,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "tag-chain" },
		});
		assert.equal(wokeOlder.status, "restored");
		assert.equal(readFileSync(join(olderVmC, "index.ts"), "utf8"), "export const v = 1;\n// edited\n");

		// 2. Real unpushed commit on top of the shallow tag clone bundles ONLY that 1 delta commit (< 8 KiB, NOT 512 KiB!)
		writeFileSync(join(tagVmB, "local-commit.txt"), "unpushed on top of tag\n");
		git(tagVmB, ["add", "local-commit.txt"]);
		git(tagVmB, ["commit", "-m", "unpushed delta on v1.0.0"]);
		const deltaSave = await saveSnapshot({
			cwd: tagVmB,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "tag-delta-chain" },
		});
		assert.equal(deltaSave.saved, true);
		if (!deltaSave.saved) throw new Error("unreachable");
		assert.ok(
			deltaSave.uploadedBytes < 8192,
			`expected compact 1-commit delta bundle (< 8 KiB), got ${deltaSave.uploadedBytes} bytes`,
		);
		const olderVmD = join(root, "older-vm-d");
		git(root, ["clone", "--depth", "1", "-b", "v0.9.0", fileUrl(originBare), olderVmD]);
		const wokeDelta = await restoreSnapshot({
			cwd: olderVmD,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "tag-delta-chain" },
		});
		assert.equal(wokeDelta.status, "restored");
		assert.equal(readFileSync(join(olderVmD, "local-commit.txt"), "utf8"), "unpushed on top of tag\n");

		// 3. Detached `git fetch origin <ref> && git checkout FETCH_HEAD` (zero refs/remotes/*, zero tags):
		// FETCH_HEAD boundary avoids bundling published history.
		const fetchHeadVm = join(root, "fetch-head-vm");
		mkdirSync(fetchHeadVm, { recursive: true });
		git(fetchHeadVm, ["init"]);
		git(fetchHeadVm, ["remote", "add", "origin", fileUrl(originBare)]);
		git(fetchHeadVm, ["fetch", "--no-tags", "--depth", "1", "origin", "refs/heads/main"]);
		git(fetchHeadVm, ["checkout", "--detach", "FETCH_HEAD"]);
		assert.equal(git(fetchHeadVm, ["rev-parse", "HEAD"]), v1Oid);
		writeFileSync(join(fetchHeadVm, "index.ts"), "export const v = 1;\n// fetch-head edit\n");
		const fetchHeadSave = await saveSnapshot({
			cwd: fetchHeadVm,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "fetch-head-chain" },
		});
		assert.equal(fetchHeadSave.saved, true);
		if (!fetchHeadSave.saved) throw new Error("unreachable");
		assert.ok(
			fetchHeadSave.uploadedBytes < 8192,
			`expected no bundle on FETCH_HEAD checkout, got ${fetchHeadSave.uploadedBytes} bytes`,
		);

		// 4. Local-only unpushed tag on a local unpushed commit MUST still be bundled (ls-remote does not confirm it).
		const localTagVm = join(root, "local-tag-vm");
		const localTagDest = join(root, "local-tag-dest");
		git(root, ["clone", "--depth", "1", "-b", "v1.0.0", fileUrl(originBare), localTagVm]);
		git(root, ["clone", "--depth", "1", "-b", "v1.0.0", fileUrl(originBare), localTagDest]);
		writeFileSync(join(localTagVm, "secret-unpushed.txt"), "tagged locally only\n");
		git(localTagVm, ["add", "secret-unpushed.txt"]);
		git(localTagVm, ["commit", "-m", "local commit with local tag"]);
		git(localTagVm, ["tag", "local-only-tag"]);
		const localTagSave = await saveSnapshot({
			cwd: localTagVm,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "local-tag-chain" },
		});
		assert.equal(localTagSave.saved, true);
		if (!localTagSave.saved) throw new Error("unreachable");
		const wokeLocalTag = await restoreSnapshot({
			cwd: localTagDest,
			agentDir,
			env: {},
			snapshots: { enabled: true, storage: fileUrl(storeDir), chain: "local-tag-chain" },
		});
		assert.equal(wokeLocalTag.status, "restored");
		assert.equal(readFileSync(join(localTagDest, "secret-unpushed.txt"), "utf8"), "tagged locally only\n");
	});
});
