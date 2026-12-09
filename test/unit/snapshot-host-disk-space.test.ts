import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AuthStorage, createAgentSession, ModelRuntime, SessionManager } from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import type { AgentSessionInternalSurface } from "../../packages/coding-agent/src/core/agent-session-methods.js";
import { runSessionSnapshotSave } from "../../packages/coding-agent/src/core/agent-session-snapshots.js";
import { hostNoticeForEvent } from "../../packages/coding-agent/src/core/host-notices.js";
import {
	assertNoWorktreeWriteErrorSinceMount,
	persistWorktreeWriteError,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	prepareSnapshotBaseInternal as prepareSnapshotBase,
	resolveWorktreeStateDir,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const disk = vi.hoisted(() => ({ freeBytes: undefined as number | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		statfs: async (path: string) => {
			const real = await actual.statfs(path);
			if (disk.freeBytes === undefined) return real;
			return { ...real, bavail: Math.floor(disk.freeBytes / real.bsize) };
		},
	};
});

const GIB = 1024 * 1024 * 1024;
const CHAIN = "disk-space";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	disk.freeBytes = undefined;
	while (cleanups.length > 0) await cleanups.pop()!();
	removeSnapshotSandboxes();
});

async function savedWorktree() {
	const sandbox = createSnapshotSandbox("atomic-disk-space-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xa1);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, mock, common, prepared, mountA, imageA: initA.imagePath, gen1 };
}

function assertNoRoomError(error: unknown, freeBytes: number): true {
	assert.ok(isSnapshotError(error), String(error));
	assert.equal(error.code, "image-too-large");
	const mib = 1024 * 1024;
	const needed = freeBytes === 0 ? "1.0 GiB" : `${Math.ceil((IMAGE_BYTES + GIB) / mib)} MiB`;
	const free = freeBytes === 0 ? "0 B" : `${Math.floor(freeBytes / mib)} MiB`;
	assert.ok(
		error.message.includes(`it needs ${needed} free (the image's full size plus 1 GiB spare), and ${free} is free`),
		error.message,
	);
	assert.match(error.message, /Free up space on that disk, or set snapshots\.imageDir/u, "names the fix");
	return true;
}

describe("a worktree image only goes where its disk can hold it at full size", () => {
	test("a restore onto a nearly full disk refuses before it downloads or writes anything", async () => {
		const env = await savedWorktree();
		const mountB = env.sandbox.mount("b");
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, mountB);
		disk.freeBytes = GIB;

		const refused = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		assert.equal(refused.status, "conversation-only", "the session goes on without the worktree");
		assert.ok(refused.status === "conversation-only" && assertNoRoomError(refused.error, GIB));
		assert.equal(env.mock.mounted.has(mountB), false, "nothing is mounted");
		const images = existsSync(stateDir)
			? readdirSync(stateDir).filter((f) => f.endsWith(".img") && !f.startsWith(".atomic-restore-lock-"))
			: [];
		assert.deepEqual(images, [], "no image was written");
	});

	test("the same restore goes ahead once the disk holds the image plus the spare", async () => {
		const env = await savedWorktree();
		const mountB = env.sandbox.mount("b");
		disk.freeBytes = IMAGE_BYTES + GIB;
		assert.ok(env.gen1.totalBytes <= IMAGE_BYTES, "the test image is at most IMAGE_BYTES");

		const restored = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
		assert.equal(restored.status, "restored");
		assert.equal(env.mock.mounted.has(mountB), true);
	});

	test("a fork into a folder on a nearly full disk refuses, and the new chain is not started", async () => {
		const env = await savedWorktree();
		disk.freeBytes = 0;

		await assert.rejects(
			forkSnapshot({ fromChain: CHAIN, chain: "copy", into: env.sandbox.mount("c"), ...env.common }),
			(error) => assertNoRoomError(error, 0),
		);
		disk.freeBytes = undefined;
		const copy = await listSnapshots({ cwd: env.mountA, chain: "copy", ...env.common });
		assert.equal(copy.head, undefined, "a refused fork leaves no chain behind");
	});

	test("init on a nearly full disk refuses before the base is copied into place", async () => {
		const sandbox = createSnapshotSandbox("atomic-disk-space-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mountA = sandbox.mount("a");
		disk.freeBytes = GIB;

		await assert.rejects(
			initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common }),
			(error) => assertNoRoomError(error, GIB),
		);
		assert.equal(mock.mounted.has(mountA), false);
	});

	test("init accepts a verified prepared base larger than snapshots.imageSizeBytes, while still enforcing disk room and the 1 TiB base cap", async () => {
		const largerBytes = IMAGE_BYTES * 2;
		const sandbox = createSnapshotSandbox("atomic-init-base-size-");
		const mock = createMockMount();
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: largerBytes,
			snapshots: snapshotSettings(sandbox, mock.controller, { imageSizeBytes: largerBytes }),
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(prepared.base.imageBytes, largerBytes);

		const smallConfig = {
			snapshots: snapshotSettings(sandbox, mock.controller, { imageSizeBytes: IMAGE_BYTES }),
			agentDir: sandbox.agentDir,
			env: {},
		};

		// Free-space guard still enforces base.imageBytes (32 MiB + 1 GiB), not snapshots.imageSizeBytes (16 MiB + 1 GiB).
		const mountTight = sandbox.mount("tight");
		disk.freeBytes = IMAGE_BYTES + GIB;
		await assert.rejects(
			initSnapshotWorktree({ cwd: mountTight, baseId: prepared.base.baseId, chain: "tight-chain", ...smallConfig }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "image-too-large" &&
				/Not enough free disk space/u.test(error.message),
		);
		assert.equal(mock.mounted.has(mountTight), false);

		// With disk room, init, save, and restore all succeed on the larger verified base without raising snapshots.imageSizeBytes.
		disk.freeBytes = undefined;
		const mountA = sandbox.mount("init-large");
		const init = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "large-base-chain",
			expectBase: { baseId: prepared.base.baseId, rawSha256: prepared.base.rawSha256 },
			...smallConfig,
		});
		assert.equal(init.base.imageBytes, largerBytes);
		assert.equal(statSync(init.imagePath).size, largerBytes);
		assert.equal(mock.mounted.has(mountA), true);

		// Also verify env-only host settings (ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags) where imageSizeBytes stays at default.
		const mountEnv = sandbox.mount("init-env-only");
		const initEnv = await initSnapshotWorktree({
			cwd: mountEnv,
			baseId: prepared.base.baseId,
			chain: "env-only-chain",
			expectBase: { baseId: prepared.base.baseId, rawSha256: prepared.base.rawSha256 },
			mountController: mock.controller,
			agentDir: sandbox.agentDir,
			env: {
				ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
				ATOMIC_SNAPSHOTS: "1",
				ATOMIC_SNAPSHOTS_STORAGE: sandbox.storeUrl,
				ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: sandbox.baseCacheDir,
				ATOMIC_SNAPSHOTS_IMAGE_DIR: sandbox.imageDir,
			},
		});
		assert.equal(initEnv.base.imageBytes, largerBytes);
		assert.equal(statSync(initEnv.imagePath).size, largerBytes);

		writeImageBlock(init.imagePath, BLOCK * 4, 0xc3);
		const saved = await saveSnapshot({ cwd: mountA, chain: "large-base-chain", ...smallConfig });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);

		const mountB = sandbox.mount("restore-large");
		const restored = await restoreSnapshot({ cwd: mountB, chain: "large-base-chain", ...smallConfig });
		assert.equal(restored.status, "restored");
		assert.equal(statSync(restored.imagePath).size, largerBytes);

		// A stored base record claiming > 1 TiB is still refused before download or mount.
		const metaPath = join(sandbox.storeDir, "bases", `${prepared.base.baseId}.json`);
		const rawMeta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
		writeFileSync(metaPath, JSON.stringify({ ...rawMeta, imageBytes: 2 ** 40 + 4096 }));
		const mountHuge = sandbox.mount("huge");
		await assert.rejects(
			initSnapshotWorktree({ cwd: mountHuge, baseId: prepared.base.baseId, chain: "huge-chain", ...smallConfig }),
			(error) => isSnapshotError(error) && error.code === "corrupt" && /larger than 1 TiB/u.test(error.message),
		);
		assert.equal(mock.mounted.has(mountHuge), false);
	});
});

/**
 * Free space that a save of `imagePath` still fits in, but in which the image can't grow to its full size: the save
 * then goes ahead and warns. On Linux a save takes no room up front, so that is a full disk. On macOS and Windows a
 * save first needs what it may write (up to the image's used size) plus the spare, and a file system that keeps no
 * holes in a sparse file (as on the macOS runners) has already given the image its full size, so no such amount
 * exists there: `undefined`.
 */
function shortForGrowthOnly(imagePath: string): number | undefined {
	if (process.platform === "linux") return 0;
	const image = statSync(imagePath);
	const used = image.blocks > 0 ? image.blocks * 512 : image.size;
	// Whole MiB, so a disk reporting free space in blocks reports exactly this much.
	const saveNeeds = Math.ceil((used + GIB) / (1024 * 1024)) * 1024 * 1024;
	const growthNeeds = Math.max(0, image.size - used) + GIB;
	return saveNeeds < growthNeeds ? saveNeeds : undefined;
}

describe("a save warns when the disk under the worktree image is running out", () => {
	test("reports lowDiskSpace with the folder, what is free and what the image may still take", async (context) => {
		const env = await savedWorktree();
		writeImageBlock(env.imageA, BLOCK * 8, 0xb2);
		const free = shortForGrowthOnly(env.imageA);
		if (free === undefined) context.skip("on this file system a save that fits leaves the image room to grow");
		disk.freeBytes = free;

		const report = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		if (!report.saved) return;
		assert.ok(report.lowDiskSpace, "the report carries the warning");
		assert.equal(report.lowDiskSpace.freeBytes, free);
		// What the image may still take is its size less what it already holds on disk: none on a file system that
		// keeps no holes in a sparse file (as on the macOS runners), most of it where it does.
		const image = statSync(env.imageA);
		assert.equal(
			report.lowDiskSpace.neededBytes,
			Math.max(0, image.size - image.blocks * 512) + GIB,
			"the image's remaining size plus the 1 GiB spare",
		);
		assert.ok(env.imageA.startsWith(report.lowDiskSpace.dir));
	});

	test("says nothing when the disk can still hold the image at full size", async () => {
		const env = await savedWorktree();
		writeImageBlock(env.imageA, BLOCK * 8, 0xb3);
		disk.freeBytes = 4 * GIB;

		const report = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		if (!report.saved) return;
		assert.equal(report.lowDiskSpace, undefined);
	});

	test("says nothing when what is free is exactly what the image may still take", async (context) => {
		const env = await savedWorktree();
		writeImageBlock(env.imageA, BLOCK * 8, 0xb4);
		const image = statSync(env.imageA);
		const used = image.blocks > 0 ? image.blocks * 512 : image.size;
		const mayStillTake = Math.max(0, image.size - used) + GIB;
		if (process.platform !== "linux" && used + GIB > mayStillTake) {
			context.skip("on this file system a save needs more room than the image may still take");
		}
		disk.freeBytes = mayStillTake;

		const report = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		if (!report.saved) return;
		assert.equal(report.lowDiskSpace, undefined);
	});
});

describe("a session warns once that the disk under its worktree image is running out", () => {
	test("the first save that finds the disk short carries the notice, later ones don't", async (context) => {
		const env = await savedWorktree();
		writeImageBlock(env.imageA, BLOCK * 12, 0xd0);
		const free = shortForGrowthOnly(env.imageA);
		if (free === undefined) context.skip("on this file system a save that fits leaves the image room to grow");
		const faux = registerFauxProvider();
		cleanups.push(() => faux.unregister());
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(env.sandbox.agentDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
		const { session } = await createAgentSession({
			cwd: env.mountA,
			agentDir: env.sandbox.agentDir,
			sessionManager: SessionManager.inMemory(env.mountA),
			modelRuntime,
			model,
			tools: ["write"],
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			snapshots: { ...env.common.snapshots, chain: CHAIN },
		});
		cleanups.push(() => session.dispose());
		const notices: (string | undefined)[] = [];
		cleanups.push(
			session.subscribe((event) => {
				if (event.type === "snapshot_saved") notices.push(event.notice);
			}),
		);
		const internal = session as unknown as AgentSessionInternalSurface;
		disk.freeBytes = free;

		for (const fill of [0xd1, 0xd2]) {
			writeImageBlock(env.imageA, BLOCK * 12, fill);
			const report = await runSessionSnapshotSave(internal, { reason: "manual" });
			assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		}
		assert.equal(notices.length, 2);
		assert.match(notices[0] ?? "", /has .+ free, less than the .+ the image may still take/u);
		assert.match(notices[0] ?? "", /Free up space on that disk\.$/u);
		assert.equal(notices[1], undefined, "said once per session");
		assert.deepEqual(
			hostNoticeForEvent(
				{ type: "snapshot_saved", reason: "manual", report: { saved: true } as never, notice: "x" },
				undefined,
			),
			{
				level: "warning",
				text: "Warning: x",
			},
		);
	});
});

describe("a save publishes only an image copy whose file system passed the controller's check", () => {
	test("a failed check fails the save, keeps the head, and was run on the copy rather than the live image", async () => {
		const env = await savedWorktree();
		const checked: Array<{ path?: string; fd?: number; imagePath: string }> = [];
		env.mock.controller.checkImage = async (options) => {
			checked.push({ path: options.path, fd: options.fd, imagePath: options.imagePath });
			throw new Error("the copy's file system has errors");
		};
		writeImageBlock(env.imageA, BLOCK * 8, 0xc4);

		const report = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(report.saved, false);
		assert.equal(checked.length, 1);
		assert.equal(checked[0]?.imagePath, env.imageA);
		// The checkpoint hands over its read-only copy as an open descriptor, or by its path on Windows.
		const copy = checked[0];
		assert.ok(
			process.platform === "win32"
				? copy?.path !== undefined && copy.path !== env.imageA && copy.fd === undefined
				: typeof copy?.fd === "number",
			`the checkpoint's read-only copy is what gets checked: ${JSON.stringify(copy)}`,
		);
		const generations = await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(generations.head?.generation, env.gen1.generation, "no generation was published");
	});
});

describe("a write error the worktree's file system reported stops saves until the worktree is mounted again", () => {
	const rootMountId = (): string | undefined => {
		const line = spawnSync("cat", ["/proc/self/mountinfo"], { encoding: "utf8" })
			.stdout.split("\n")
			.find((l) => l.split(" ")[4] === "/");
		return line?.split(" ")[0];
	};

	const recordFolders = (dir: string): string[] => {
		const first = join(dir, "first", "records");
		const second = join(dir, "second", "records");
		for (const folder of [dirname(first), dirname(second)]) mkdirSync(folder, { recursive: true, mode: 0o700 });
		return [first, second];
	};

	test.skipIf(process.platform !== "linux")("refuses while the error's mount is still the one in use", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-write-error-"));
		try {
			const imagePath = join(dir, "worktree.img");
			const dirs = recordFolders(dir);
			const record = {
				version: 1 as const,
				mountId: rootMountId() ?? "",
				at: "2026-12-05T00:00:00Z",
				detail: "No space left on device",
			};
			assert.equal(await persistWorktreeWriteError(imagePath, record, dirs), true);
			await assert.rejects(assertNoWorktreeWriteErrorSinceMount(imagePath, "/", dirs), (error) => {
				assert.ok(isSnapshotError(error));
				assert.equal(error.code, "corrupt");
				assert.match(error.message, /No space left on device/u);
				assert.match(error.message, /mount it again/u);
				return true;
			});
			await assert.rejects(
				assertNoWorktreeWriteErrorSinceMount(imagePath, "/", dirs, "chain-a1"),
				(error) =>
					isSnapshotError(error) &&
					error.message.includes(
						"(`sudo umount /`). Then mount it again with `cd / && atomic snapshots restore --chain chain-a1 --into /` and `cd /` to save what the disk really holds, or discard the changes since the last save with `cd / && atomic snapshots restore --chain chain-a1 --force --into /`.",
					),
				"the refusal gives the restore command that works from any folder",
			);
			await assert.rejects(
				assertNoWorktreeWriteErrorSinceMount(imagePath, "/", dirs),
				"the record stays while the mount does",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform !== "linux")("forgets an error recorded on an earlier mount", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-write-error-"));
		try {
			const imagePath = join(dir, "worktree.img");
			const dirs = recordFolders(dir);
			const record = {
				version: 1 as const,
				mountId: "999999999",
				at: "2026-12-05T00:00:00Z",
				detail: "Input/output error",
			};
			assert.equal(await persistWorktreeWriteError(imagePath, record, dirs), true);
			await assertNoWorktreeWriteErrorSinceMount(imagePath, "/", dirs);
			assert.deepEqual(readdirSync(dirs[0]!), [], "the record is gone");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform !== "linux")(
		"an error whose mount couldn't be named, or a mount Atomic can't identify now, still refuses",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "atomic-write-error-"));
			try {
				const imagePath = join(dir, "worktree.img");
				const dirs = recordFolders(dir);
				const unnamed = { version: 1 as const, mountId: "unknown", at: "2026-12-05T00:00:00Z", detail: "EIO" };
				assert.equal(await persistWorktreeWriteError(imagePath, unnamed, dirs), true);
				await assert.rejects(assertNoWorktreeWriteErrorSinceMount(imagePath, "/", dirs), /EIO/u);

				const earlier = { ...unnamed, mountId: "999999999", detail: "No space left on device" };
				assert.equal(await persistWorktreeWriteError(imagePath, earlier, dirs), true);
				const notAMount = join(dir, "not-mounted");
				mkdirSync(notAMount);
				await assert.rejects(
					assertNoWorktreeWriteErrorSinceMount(imagePath, notAMount, dirs),
					/No space left on device/u,
					"without the current mount's identity the record is kept and refuses",
				);
				assert.equal(readdirSync(dirs[0]!).length, 1, "the record stays");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	test.skipIf(process.platform !== "linux")(
		"a record goes to the next private folder when the first can be read by others",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "atomic-write-error-"));
			try {
				const imagePath = join(dir, "worktree.img");
				const dirs = recordFolders(dir);
				mkdirSync(dirs[0]!, { recursive: true });
				chmodSync(dirs[0]!, 0o755);
				const record = {
					version: 1 as const,
					mountId: rootMountId() ?? "",
					at: "2026-12-05T00:00:00Z",
					detail: "EIO",
				};
				assert.equal(await persistWorktreeWriteError(imagePath, record, dirs), true);
				assert.deepEqual(readdirSync(dirs[0]!), [], "nothing is written where others can read");
				assert.equal(readdirSync(dirs[1]!).length, 1);
				chmodSync(dirname(dirs[1]!), 0o755);
				assert.equal(
					await persistWorktreeWriteError(imagePath, record, [dirs[1]!]),
					false,
					"a folder inside a folder others can open is refused too",
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
