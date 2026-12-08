import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	prepareSnapshotBase,
	restoreSnapshot,
	saveSnapshot,
	snapshotHead,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	collectSnapshotStoreGarbage,
	dataObjectKey,
	LocalSnapshotObjectStore,
	openSnapshotObjectStore,
	registerSnapshotObjectStoreProvider,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { reassembleBdiffFromChunks } from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import {
	loadImageManifest,
	manifestLayers,
	saveSnapshotInternal,
} from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	createDefaultMountController,
	linuxLoopDeviceLetGo,
	verifyMountedLinuxLoopIdentity,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	readChainMarker,
	resolveWorktreeStateDir,
	writeChainMarker,
	writePendingSaveMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { loadNativeBlockdiff } from "../../packages/coding-agent/src/core/snapshots/native-blockdiff.js";
import { MAX_STACK_LAYERS_WRITTEN } from "../../packages/coding-agent/src/core/snapshots/types.js";
import { NODE_TS_SOURCE_HOOK } from "../helpers/node-ts-sources.js";

const SNAPSHOTS_MODULE = new URL("../../packages/coding-agent/src/core/snapshots/index.ts", import.meta.url).href;

/** What a save may write as one manifest, which a test lowers instead of writing 16 MiB of chunk records. */
const manifestWriteLimit = vi.hoisted(() => ({ bytes: undefined as number | undefined }));
vi.mock("../../packages/coding-agent/src/core/snapshots/types.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/types.js")>();
	return {
		...actual,
		get MAX_MANIFEST_WRITE_BYTES() {
			return manifestWriteLimit.bytes ?? actual.MAX_MANIFEST_WRITE_BYTES;
		},
	};
});

/** What a save's room check measured the save may write, which a test lowers as if the image had grown since. */
const measuredSaveWrites = vi.hoisted(() => ({ bytes: undefined as number | undefined }));
vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...actual,
		async assertSaveRoom(...args: Parameters<typeof actual.assertSaveRoom>) {
			const measured = await actual.assertSaveRoom(...args);
			return measuredSaveWrites.bytes ?? measured;
		},
	};
});

/** A system program by its full path in the system folders, never one found through PATH or the current folder. */
function foundSystemProgram(name: string): string | undefined {
	return ["/usr/sbin", "/sbin", "/usr/bin", "/bin"].map((dir) => join(dir, name)).find((path) => existsSync(path));
}

/** {@link foundSystemProgram}, for a program the test needs. */
function systemProgram(name: string): string {
	const found = foundSystemProgram(name);
	if (found === undefined) throw new Error(`${name} isn't in the system folders`);
	return found;
}

const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const sudoProgram = foundSystemProgram("sudo");
const trueProgram = foundSystemProgram("true");
const canMountXfs =
	process.platform === "linux" &&
	xfsRoot !== undefined &&
	((typeof process.getuid === "function" && process.getuid() === 0) ||
		(sudoProgram !== undefined &&
			trueProgram !== undefined &&
			spawnSync(sudoProgram, ["-n", trueProgram], { stdio: "ignore" }).status === 0)) &&
	["mkfs.xfs", "fsfreeze"].every((name) => foundSystemProgram(name) !== undefined);

const IMAGE_BYTES = 512 * 1024 * 1024;

/** Trims the free space of the mounted worktree, which punches holes in its image where deleted files were. */
function trimWorktree(mountPoint: string): void {
	const trimmed = spawnSync(systemProgram("sudo"), ["-n", systemProgram("fstrim"), mountPoint], { stdio: "ignore" });
	assert.equal(trimmed.status, 0, "fstrim ran");
}
/** A folder on another file system than the XFS one, for a base cache the image can't share blocks with. */
const otherFileSystemRoot =
	xfsRoot === undefined
		? undefined
		: [tmpdir(), "/dev/shm"].find((dir) => existsSync(dir) && statSync(dir).dev !== statSync(xfsRoot).dev);
const tempDirs: string[] = [];
const mounts: string[] = [];
const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	manifestWriteLimit.bytes = undefined;
	measuredSaveWrites.bytes = undefined;
	while (stores.length > 0) await stores.pop()!.close();
	while (mounts.length > 0)
		spawnSync(systemProgram("sudo"), ["-n", systemProgram("umount"), mounts.pop()!], { stdio: "ignore" });
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** A machine: its own agent folder, image folder and base cache, saving to the shared store at `storeDir`. */
function machine(
	root: string,
	name: string,
	storeDir: string,
	settings: {
		readonly baseCacheDir?: string;
		readonly maxDiffBytes?: number;
		readonly keepGenerations?: number;
		/** Keep prepared bases in their own storage beside the snapshot storage. */
		readonly separateBaseStorage?: boolean;
		readonly chunkSizeBytes?: number;
	} = {},
) {
	const agentDir = join(root, name, "agent");
	mkdirSync(agentDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: settings.baseCacheDir ?? join(root, name, "bases"),
		imageDir: join(root, name, "images"),
		imageSizeBytes: IMAGE_BYTES,
		...(settings.maxDiffBytes !== undefined ? { maxDiffBytes: settings.maxDiffBytes } : {}),
		...(settings.keepGenerations !== undefined ? { keepGenerations: settings.keepGenerations } : {}),
		...(settings.separateBaseStorage ? { baseStorage: pathToFileURL(join(root, "base-store")).toString() } : {}),
		...(settings.chunkSizeBytes !== undefined ? { chunkSizeBytes: settings.chunkSizeBytes } : {}),
	};
	const common = { snapshots, agentDir, env: {} };
	return {
		snapshots,
		common,
		async save(cwd: string, chain: string, reason: "turn-end" | "release" = "turn-end") {
			const saved = await saveSnapshot({ cwd, chain, reason, verifyTarget: true, ...common });
			assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
			if (!saved.saved) throw new Error("unreachable");
			return saved;
		},
		async stateDir(cwd: string): Promise<string> {
			return (await resolveWorktreeStateDir(snapshots.imageDir, cwd)).stateDir;
		},
	};
}

async function setUp(
	prefix: string,
	settings: Parameters<typeof machine>[3] = {},
	baseFiles: (mountPoint: string) => void = (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
) {
	const root = mkdtempSync(join(xfsRoot!, prefix));
	tempDirs.push(root);
	const storeDir = join(root, "store");
	const a = machine(root, "a", storeDir, settings);
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		setup: baseFiles,
		...a.common,
	});
	const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString(), cacheMaxBytes: 0 });
	stores.push(store);
	const mount = (name: string): string => {
		const path = join(root, name);
		mounts.push(path);
		return path;
	};
	const init = async (cwd: string, chain: string): Promise<void> => {
		await initSnapshotWorktree({ cwd, baseId: prepared.base.baseId, chain, ...a.common });
	};
	return { root, storeDir, store, a, prepared, mount, init };
}

/**
 * Rebuilds a generation's image independently of the save path: each layer's `.bdiff` reassembled from storage and
 * applied in order onto the base, as a restore applies them.
 */
async function rebuildGeneration(
	store: SnapshotObjectStore,
	snapshotId: string,
	basePath: string,
	dir: string,
): Promise<{ readonly path: string; readonly layers: number }> {
	const manifest = await loadImageManifest(store, snapshotId);
	const layers = manifestLayers(manifest);
	mkdirSync(dir, { recursive: true });
	let current = basePath;
	let baseSize = manifest.base.imageBytes;
	for (const [index, layer] of layers.entries()) {
		const bdiff = join(dir, `${snapshotId}-${index}.bdiff`);
		await reassembleBdiffFromChunks(store, {
			targetSize: layer.imageBytes,
			baseSize,
			chunkSizeBytes: layer.chunkSizeBytes,
			chunks: layer.chunks,
			outBdiffPath: bdiff,
		});
		const out = join(dir, `${snapshotId}-${index}.img`);
		await loadNativeBlockdiff().blockdiffApply({ bdiffInput: bdiff, targetFile: out, baseFile: current });
		if (current !== basePath) unlinkSync(current);
		unlinkSync(bdiff);
		current = out;
		baseSize = layer.imageBytes;
	}
	return { path: current, layers: layers.length };
}

/** Asserts that every listed generation rebuilds to exactly the image its save captured. */
async function assertGenerationsRebuild(
	store: SnapshotObjectStore,
	snapshotIds: readonly string[],
	basePath: string,
	dir: string,
): Promise<void> {
	for (const snapshotId of snapshotIds) {
		const manifest = await loadImageManifest(store, snapshotId);
		const captured = manifest.diff.targetRawSha256;
		assert.ok(captured, `generation ${manifest.generation} recorded the SHA-256 of the image it captured`);
		const rebuilt = await rebuildGeneration(store, snapshotId, basePath, dir);
		assert.equal(sha256File(rebuilt.path), captured, `generation ${manifest.generation} rebuilds byte for byte`);
		unlinkSync(rebuilt.path);
	}
}

/** The stored objects under `dir` that hold `bytes`, read as stored and, when they decompress, decompressed. */
function objectsHolding(dir: string, bytes: Buffer): string[] {
	const holding: string[] = [];
	const scan = (folder: string): void => {
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isDirectory()) {
				scan(path);
				continue;
			}
			const stored = readFileSync(path);
			let read = stored;
			try {
				read = zstdDecompressSync(stored);
			} catch {}
			if (read.includes(bytes)) holding.push(path);
		}
	};
	scan(dir);
	return holding;
}

async function manifestOf(store: SnapshotObjectStore, snapshotId: string) {
	return await loadImageManifest(store, snapshotId);
}

describe.skipIf(!canMountXfs)("saves that store only what changed since the last one, on a real XFS mount", () => {
	test("each save adds one layer, holes included, and every generation rebuilds byte for byte", async () => {
		const t = await setUp("atomic-stack-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "stack");
		// A file that stays keeps one diff against the base large, so the hole below doesn't start the stack over.
		writeFileSync(join(wt, "keep.bin"), Buffer.alloc(8 * 1024 * 1024, 0x30));
		writeFileSync(join(wt, "one.bin"), Buffer.alloc(1024 * 1024, 0x31));
		const ids = [(await t.a.save(wt, "stack")).snapshotId];
		const first = await manifestOf(t.store, ids[0]!);
		assert.equal(first.version, 3, "the first save is one diff against the base");
		assert.ok(existsSync(join(await t.a.stateDir(wt), CHECKPOINT_BINDING_FILENAME)), "the save kept its copy");

		const imagePath = (await readChainMarker(await t.a.stateDir(wt)))!.imagePath;
		const allocatedBytes = (): number => statSync(imagePath).blocks * 512;
		const holeStep = 2;
		const steps: readonly (() => void)[] = [
			() => writeFileSync(join(wt, "two.txt"), "second generation\n"),
			() => writeFileSync(join(wt, "one.bin"), Buffer.alloc(256 * 1024, 0x32), { flag: "r+" }),
			// Trimming the freed blocks punches holes in the image where its parent has data: the layer must
			// carry them as zeros.
			() => {
				rmSync(join(wt, "one.bin"));
				const before = allocatedBytes();
				trimWorktree(wt);
				assert.ok(allocatedBytes() <= before - 512 * 1024, "the trim punched holes in the image");
			},
		];
		for (const [index, step] of steps.entries()) {
			step();
			const saved = await t.a.save(wt, "stack");
			assert.equal(saved.unchanged, false);
			ids.push(saved.snapshotId);
			const manifest = await manifestOf(t.store, saved.snapshotId);
			assert.equal(manifest.version, 4, `save ${index + 2} stacks on the head`);
			const layers = manifestLayers(manifest);
			assert.equal(layers.length, index + 2);
			assert.deepEqual(
				layers.map((layer) => layer.chunkSizeBytes),
				layers.map((_, i) => (i === 0 ? 8 : 64) * 1024 * 1024),
				"8 MiB chunks for the one diff against the base, 64 MiB for each layer on it",
			);
			assert.deepEqual(layers.at(-1)!.against, {
				generation: layers.at(-2)!.generation,
				snapshotId: layers.at(-2)!.snapshotId,
			});
			assert.ok(
				layers.at(-1)!.diffDataBytes < first.diff.diffDataBytes,
				`layer ${index + 2} holds only what changed (${layers.at(-1)!.diffDataBytes} bytes)`,
			);
			if (index === holeStep) {
				assert.ok(layers.at(-1)!.diffDataBytes >= 512 * 1024, "the punched holes are in the layer");
			}
		}

		await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 180_000);

	test("an idle save after a stacked one makes no generation, and the next write adds a layer", async () => {
		const t = await setUp("atomic-stack-idle-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "idle");
		writeFileSync(join(wt, "a.txt"), "a\n");
		await t.a.save(wt, "idle");
		writeFileSync(join(wt, "b.txt"), "b\n");
		const stacked = await t.a.save(wt, "idle");
		const idle = await t.a.save(wt, "idle");
		assert.equal(idle.unchanged, true);
		assert.equal(idle.generation, stacked.generation);
		assert.equal(idle.uploadedBytes, 0);
		writeFileSync(join(wt, "c.txt"), "c\n");
		const next = await t.a.save(wt, "idle");
		assert.equal(next.unchanged, false);
		assert.equal(next.generation, stacked.generation + 1);
		assert.equal(manifestLayers(await manifestOf(t.store, next.snapshotId)).length, 3);
	}, 120_000);

	test("a release save right after a write keeps that write", async () => {
		const t = await setUp("atomic-stack-release-write-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-write");
		writeFileSync(join(wt, "a.txt"), "a\n");
		await t.a.save(wt, "release-write");
		const data = randomBytes(256 * 1024);
		writeFileSync(join(wt, "late.bin"), data);
		await t.a.save(wt, "release-write", "release");
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "release-write", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.ok(readFileSync(join(woken, "late.bin")).equals(data), "the write made just before the release is saved");
	}, 180_000);

	test("a release refuses, changing nothing, while another mount namespace holds the worktree, and saves once it lets go", async () => {
		const t = await setUp("atomic-stack-release-ns-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-ns");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-ns");
		// A process in a mount namespace of its own mounts the worktree's file system again, on a private folder, where
		// the unmount here doesn't reach. Its other mounts stay slaves of these, so it holds no other test's worktree. It
		// runs until the test closes the pipe it reads from: nothing is stopped by a remembered pid.
		const hold = join(t.root, "hold");
		mkdirSync(hold);
		const holder = spawn(
			systemProgram("sudo"),
			[
				"-n",
				systemProgram("unshare"),
				"--mount",
				"--propagation",
				"slave",
				systemProgram("sh"),
				"-c",
				'"$0" --bind "$1" "$1" && "$0" --make-private "$1" && "$0" --bind "$2" "$1" && echo ready && read line',
				systemProgram("mount"),
				hold,
				wt,
			],
			{ stdio: ["pipe", "pipe", "ignore"] },
		);
		const ended = new Promise<void>((done) => holder.once("exit", () => done()));
		const data = randomBytes(256 * 1024);
		try {
			await new Promise<void>((ready, reject) => {
				holder.stdout!.once("data", () => ready());
				holder.once("exit", () => reject(new Error("the namespace holder ended early")));
			});
			writeFileSync(join(wt, "late.bin"), data);
			const refused = await saveSnapshot({ cwd: wt, chain: "release-ns", reason: "release", ...t.a.common });
			assert.equal(refused.saved, false, "a detach here wouldn't end the file system");
			if (refused.saved) throw new Error("unreachable");
			assert.equal(refused.error.code, "busy");
			assert.equal(
				refused.error.message.replace(/\(pid \d+\)/u, "(pid N)"),
				`The worktree at "${wt}" is also mounted in another mount namespace, held by sh (pid N), so detaching it ` +
					"here wouldn't end its file system and the save could miss what is written there. Nothing was saved and " +
					"the worktree is still mounted. Stop those programs, then run the command again.",
			);
			assert.ok(readFileSync(join(wt, "late.bin")).equals(data), "the worktree is still mounted, its data intact");
			assert.equal((await t.store.getHead("release-ns"))?.head.snapshotId, first.snapshotId, "the head didn't move");
		} finally {
			holder.stdin!.end();
			await ended;
		}
		// Once the namespace lets go, the release saves the write.
		await t.a.save(wt, "release-ns", "release");
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "release-ns", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.ok(readFileSync(join(woken, "late.bin")).equals(data), "the write made just before the release is saved");
	}, 180_000);

	test("a release whose unmount leaves the file system alive in a namespace no program is in refuses and mounts the worktree again", async () => {
		const t = await setUp("atomic-stack-release-hidden-ns-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-hidden");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-hidden");
		// A mount namespace kept by a file, with no process in it, where the worktree's file system is mounted again on a
		// private folder: no look at the processes finds it. The file must be in a private mount.
		const nsDir = join(t.root, "ns");
		const hold = join(t.root, "hold");
		mkdirSync(nsDir);
		mkdirSync(hold);
		const sudo = (...args: string[]) => {
			const ran = spawnSync(systemProgram("sudo"), ["-n", ...args], { stdio: ["ignore", "ignore", "pipe"] });
			assert.equal(ran.status, 0, `${args.join(" ")}: ${ran.stderr?.toString()}`);
		};
		sudo(systemProgram("mount"), "--bind", nsDir, nsDir);
		const namespaceFile = join(nsDir, "mnt");
		let kept = false;
		try {
			sudo(systemProgram("mount"), "--make-private", nsDir);
			writeFileSync(namespaceFile, "");
			sudo(
				systemProgram("unshare"),
				`--mount=${namespaceFile}`,
				"--propagation",
				"slave",
				systemProgram("sh"),
				"-c",
				'"$0" --bind "$1" "$1" && "$0" --make-private "$1" && "$0" --bind "$2" "$1"',
				systemProgram("mount"),
				hold,
				wt,
			);
			kept = true;
			const device = statSync(wt).dev;
			const deviceBigInt = statSync(wt, { bigint: true }).dev;
			const loopMajor = ((deviceBigInt >> 8n) & 0xfffn) | ((deviceBigInt >> 32n) & ~0xfffn);
			const loopMinor = (deviceBigInt & 0xffn) | ((deviceBigInt >> 12n) & ~0xffn);
			const loopDevPath = `/dev/${basename(realpathSync(`/sys/dev/block/${loopMajor}:${loopMinor}`))}`;
			const data = randomBytes(256 * 1024);
			writeFileSync(join(wt, "late.bin"), data);
			const refused = await saveSnapshot({ cwd: wt, chain: "release-hidden", reason: "release", ...t.a.common });
			assert.equal(refused.saved, false, "the image could still change");
			if (refused.saved) throw new Error("unreachable");
			assert.equal(refused.error.code, "busy");
			assert.equal(
				refused.error.message,
				`Detaching the worktree at "${wt}" didn't release its image: the image is still attached to ${loopDevPath}, ` +
					"so it can still change. Nothing was saved. Stop any programs or close any open references using it, " +
					"then run the command again.",
			);
			assert.equal(statSync(wt).dev, device, "mounted again on the loop device that still held the image");
			assert.ok(readFileSync(join(wt, "late.bin")).equals(data), "the worktree is mounted again, its data intact");
			assert.equal(
				(await t.store.getHead("release-hidden"))?.head.snapshotId,
				first.snapshotId,
				"the head didn't move",
			);
		} finally {
			if (kept) sudo(systemProgram("umount"), namespaceFile);
			sudo(systemProgram("umount"), nsDir);
		}
		// Once that namespace is gone, the release saves.
		await t.a.save(wt, "release-hidden", "release");
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "release-hidden", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.equal(
			readFileSync(join(woken, "late.bin")).length,
			256 * 1024,
			"the write made before the release is saved",
		);
	}, 180_000);

	test("linuxLoopDeviceLetGo confirms a reused real loop device immediately and still refuses when our inode remains bound", async () => {
		const loopDir = realpathSync(mkdtempSync(join(xfsRoot!, "atomic-stack-loop-let-go-real-")));
		const imgA = join(loopDir, "image-a.img");
		const imgB = join(loopDir, "image-b.img");
		writeFileSync(imgA, Buffer.alloc(1024 * 1024));
		writeFileSync(imgB, Buffer.alloc(1024 * 1024));
		const imgAStat = statSync(imgA, { bigint: true });
		const imgBStat = statSync(imgB, { bigint: true });
		const identityOf = (st: { readonly dev: bigint; readonly ino: bigint }) => {
			const major = ((st.dev >> 8n) & 0xfffn) | ((st.dev >> 32n) & ~0xfffn);
			const minor = (st.dev & 0xffn) | ((st.dev >> 12n) & ~0xffn);
			return `${major}:${minor} ${st.ino}`;
		};
		const imgAIdentity = identityOf(imgAStat);
		const imgBIdentity = identityOf(imgBStat);
		const sudoRun = (...args: string[]) =>
			spawnSync(systemProgram("sudo"), ["-n", ...args], { stdio: ["ignore", "pipe", "pipe"] });
		const sudo = (...args: string[]) => {
			const ran = sudoRun(...args);
			assert.equal(ran.status, 0, `${args.join(" ")}: ${ran.stderr?.toString()}`);
			return ran.stdout.toString().trim();
		};
		// Detaches a loop device ONLY when its current kernel (BACK-MAJ:MIN, BACK-INO) still matches the exact file
		// this test attached (never detaching a minor reallocated to another test). Keeps ownership records until
		// detach is confirmed, and preserves `loopDir` if any cleanup fails.
		const owned: Array<{ readonly dev: string; readonly identity: string }> = [];
		let cleanupFailed = false;
		const detachOwnedAt = (index: number) => {
			const entry = owned[index];
			if (entry === undefined) return;
			try {
				const current = sudoRun(
					systemProgram("losetup"),
					"--list",
					"--noheadings",
					"--raw",
					"--output",
					"BACK-MAJ:MIN,BACK-INO",
					entry.dev,
				);
				assert.equal(current.status, 0, `inspect ${entry.dev} before detach: ${current.stderr?.toString()}`);
				const actual = current.stdout
					.toString()
					.trim()
					.replace(/[ \t]+/gu, " ");
				if (actual === entry.identity) {
					const detached = sudoRun(systemProgram("losetup"), "--detach", entry.dev);
					assert.equal(
						detached.status,
						0,
						`detach ${entry.dev} (${entry.identity}): ${detached.stderr?.toString()}`,
					);
				}
				owned.splice(index, 1);
			} catch (error) {
				cleanupFailed = true;
				throw error;
			}
		};
		const releaseAllOwned = () => {
			const errors: unknown[] = [];
			for (let i = owned.length - 1; i >= 0; i -= 1) {
				try {
					detachOwnedAt(i);
				} catch (error) {
					errors.push(error);
				}
			}
			if (errors.length > 0) throw errors[0];
		};
		try {
			// 1. Bind imgA, detach it, and rebind the exact same loop device to imgB (retrying if a parallel test grabs
			//    the freed slot in between): linuxLoopDeviceLetGo must confirm let-go immediately without waiting 10 s.
			let reusedDev = "";
			for (let attempt = 0; attempt < 20; attempt += 1) {
				const dev = sudo(systemProgram("losetup"), "--find", "--show", imgA);
				owned.push({ dev, identity: imgAIdentity });
				detachOwnedAt(owned.length - 1);
				if (sudoRun(systemProgram("losetup"), dev, imgB).status === 0) {
					owned.push({ dev, identity: imgBIdentity });
					reusedDev = dev;
					break;
				}
			}
			assert.ok(reusedDev !== "", "rebound the freed loop device to image-b");
			const reusedRdev = lstatSync(reusedDev, { bigint: true }).rdev;
			const reuseStart = performance.now();
			const reusedResult = await linuxLoopDeviceLetGo(reusedRdev, {
				dev: imgAStat.dev,
				ino: imgAStat.ino,
			});
			assert.equal(reusedResult, true, "reused loop device is confirmed detached when no loop holds image-a");
			assert.ok(
				performance.now() - reuseStart < 5_000,
				`confirmed loop reuse without 10 s stall (took ${Math.round(performance.now() - reuseStart)} ms)`,
			);

			// 2. While reusedDev still holds imgB, attach imgA on a SECOND loop device: linuxLoopDeviceLetGo must see
			//    that imgA's inode is still attached and refuse as held (false), never detached.
			const secondDev = sudo(systemProgram("losetup"), "--find", "--show", imgA);
			owned.push({ dev: secondDev, identity: imgAIdentity });
			const secondHeldResult = await linuxLoopDeviceLetGo(reusedRdev, {
				dev: imgAStat.dev,
				ino: imgAStat.ino,
			});
			assert.equal(
				secondHeldResult,
				false,
				"reused loop device still reports held when another loop device holds our image's inode",
			);

			// 3. Detach reusedDev (so reusedDev is now empty/unbound) while secondDev STILL holds imgA:
			//    even on the empty-device path, linuxLoopDeviceLetGo must still report held (false), never detached!
			detachOwnedAt(0);
			const emptyWithSecondHeld = await linuxLoopDeviceLetGo(reusedRdev, {
				dev: imgAStat.dev,
				ino: imgAStat.ino,
			});
			assert.equal(
				emptyWithSecondHeld,
				false,
				"empty loop device still reports held when a second loop device holds our image's inode",
			);
			releaseAllOwned();

			// 4. Bind imgA on a loop device, then replace imgA's path on disk with another inode while the loop device
			//    still holds imgA: must never confirm detached, and must classify as held (false).
			const heldDev = sudo(systemProgram("losetup"), "--find", "--show", imgA);
			owned.push({ dev: heldDev, identity: imgAIdentity });
			const heldRdev = lstatSync(heldDev, { bigint: true }).rdev;
			unlinkSync(imgA);
			writeFileSync(imgA, Buffer.alloc(1024 * 1024));
			const swappedResult = await linuxLoopDeviceLetGo(heldRdev, {
				dev: imgAStat.dev,
				ino: imgAStat.ino,
			});
			assert.equal(swappedResult, false, "still-held unlinked/replaced image is classified as held, never detached");
		} finally {
			releaseAllOwned();
			if (!cleanupFailed && owned.length === 0) rmSync(loopDir, { recursive: true, force: true });
		}
	}, 180_000);

	test("a release save whose image file is replaced right after unmount refuses and never remounts the replacement", async () => {
		const t = await setUp("atomic-stack-release-replaced-img-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-replaced");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-replaced");
		const marker = (await readChainMarker(await t.a.stateDir(wt)))!;
		const imagePath = marker.imagePath;
		const movedPath = `${imagePath}.orig`;
		writeFileSync(join(wt, "b.txt"), "b\n");
		const refused = await saveSnapshotInternal({
			cwd: wt,
			chain: "release-replaced",
			reason: "release",
			onDetached: () => {
				// Replace imagePath with a different inode immediately after unmount.
				renameSync(imagePath, movedPath);
				copyFileSync(movedPath, imagePath);
			},
			...t.a.common,
		});
		assert.equal(refused.saved, false, "refuses when image file was replaced after detach");
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "io");
		assert.match(refused.error.message, /changed while detaching/u);
		assert.match(refused.error.message, /left detached instead of mounting an unverified image/u);
		// Verify wt was NOT remounted with the replacement image.
		const mountInfo = readFileSync("/proc/self/mountinfo", "utf8");
		assert.equal(
			mountInfo.split("\n").some((line) => line.split(" ")[4] === wt),
			false,
			"worktree stays detached rather than mounting the unverified replacement image",
		);
		assert.equal(
			(await t.store.getHead("release-replaced"))?.head.snapshotId,
			first.snapshotId,
			"chain head did not advance",
		);
	}, 180_000);

	test("a release save whose image path is replaced with a FIFO refuses promptly without blocking", async () => {
		const t = await setUp("atomic-stack-release-fifo-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-fifo");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-fifo");
		const marker = (await readChainMarker(await t.a.stateDir(wt)))!;
		const imagePath = marker.imagePath;
		const movedPath = `${imagePath}.orig`;
		writeFileSync(join(wt, "b.txt"), "b\n");
		let fifoMade = false;
		const savePromise = saveSnapshotInternal({
			cwd: wt,
			chain: "release-fifo",
			reason: "release",
			onDetached: () => {
				renameSync(imagePath, movedPath);
				const ran = spawnSync(systemProgram("mkfifo"), [imagePath], { stdio: ["ignore", "pipe", "pipe"] });
				assert.equal(ran.status, 0, `mkfifo: ${ran.stderr?.toString()}`);
				fifoMade = true;
			},
			...t.a.common,
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const refused = await Promise.race([
				savePromise,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("BLOCKED_ON_FIFO")), 5_000);
				}),
			]);
			assert.equal(refused.saved, false, "refuses when image path was replaced with a FIFO");
			if (refused.saved) throw new Error("unreachable");
			assert.equal(refused.error.code, "io");
			assert.match(refused.error.message, /left detached instead of mounting an unverified image/u);
			const mountInfo = readFileSync("/proc/self/mountinfo", "utf8");
			assert.equal(
				mountInfo.split("\n").some((line) => line.split(" ")[4] === wt),
				false,
				"worktree stays detached",
			);
			assert.equal((await t.store.getHead("release-fifo"))?.head.snapshotId, first.snapshotId);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			if (fifoMade && existsSync(imagePath)) {
				// Unblock any reader that opened the FIFO without O_NONBLOCK before cleaning up.
				try {
					const fd = openSync(imagePath, fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
					closeSync(fd);
				} catch {}
				unlinkSync(imagePath);
			}
			await savePromise.catch(() => {});
		}
	}, 60_000);

	test("renaming the image's parent directory away and back during a release diff still reads and saves the verified inode", async () => {
		const t = await setUp("atomic-stack-release-parent-swap-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-parent-swap");
		writeFileSync(join(wt, "a.txt"), "a\n");
		await t.a.save(wt, "release-parent-swap");
		const marker = (await readChainMarker(await t.a.stateDir(wt)))!;
		const imagePath = marker.imagePath;
		const parentDir = dirname(imagePath);
		const movedParent = `${parentDir}.moved`;
		writeFileSync(join(wt, "original.txt"), "from-original-inode\n");
		let swapped = false;
		const restoreParent = () => {
			if (!swapped) return;
			const movedTmp = join(movedParent, ".atomic-save-tmp");
			const fakeTmp = join(parentDir, ".atomic-save-tmp");
			if (existsSync(fakeTmp) && !existsSync(movedTmp)) renameSync(fakeTmp, movedTmp);
			rmSync(parentDir, { recursive: true, force: true });
			renameSync(movedParent, parentDir);
			swapped = false;
		};
		const unregister = registerSnapshotObjectStoreProvider("file", (parsed) => {
			if (parsed.storageType !== "local") throw new Error(`expected file storage, got ${parsed.storageType}`);
			const store = new LocalSnapshotObjectStore(parsed.rootDir, parsed.canonicalUrl);
			const origPutIfAbsent = store.putIfAbsent.bind(store);
			return Object.assign(store, {
				putIfAbsent: async (...args: Parameters<typeof origPutIfAbsent>) => {
					restoreParent();
					return await origPutIfAbsent(...args);
				},
			});
		});
		try {
			const saved = await saveSnapshotInternal({
				cwd: wt,
				chain: "release-parent-swap",
				reason: "release",
				verifyTarget: true,
				onEvent: (event) => {
					if (event.type === "checkpoint-captured") {
						renameSync(parentDir, movedParent);
						mkdirSync(parentDir, { mode: 0o700 });
						const movedTmp = join(movedParent, ".atomic-save-tmp");
						if (existsSync(movedTmp)) renameSync(movedTmp, join(parentDir, ".atomic-save-tmp"));
						writeFileSync(imagePath, Buffer.alloc(1024 * 1024, 0xee));
						swapped = true;
					}
				},
				...t.a.common,
			});
			assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
			const woken = t.mount("wt-woken");
			const woke = await restoreSnapshot({ cwd: woken, chain: "release-parent-swap", ...t.a.common });
			assert.equal(woke.status, "restored", JSON.stringify(woke));
			assert.equal(
				readFileSync(join(woken, "original.txt"), "utf8"),
				"from-original-inode\n",
				"saved bytes came from the verified open inode despite parent-directory swap during diff",
			);
		} finally {
			restoreParent();
			unregister();
		}
	}, 180_000);

	test("a late upload failure after release diff never mounts an image replaced on disk", async () => {
		const t = await setUp("atomic-stack-release-late-replace-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-late-replace");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-late-replace");
		const marker = (await readChainMarker(await t.a.stateDir(wt)))!;
		const imagePath = marker.imagePath;
		const movedPath = `${imagePath}.orig`;
		writeFileSync(join(wt, "b.txt"), "b\n");
		let replaced = false;
		const unregister = registerSnapshotObjectStoreProvider("file", (parsed) => {
			if (parsed.storageType !== "local") throw new Error(`expected file storage, got ${parsed.storageType}`);
			const store = new LocalSnapshotObjectStore(parsed.rootDir, parsed.canonicalUrl);
			return Object.assign(store, {
				putIfAbsent: async () => {
					if (!replaced) {
						renameSync(imagePath, movedPath);
						copyFileSync(movedPath, imagePath);
						replaced = true;
					}
					throw new Error("simulated upload failure after diff");
				},
			});
		});
		try {
			const refused = await saveSnapshot({
				cwd: wt,
				chain: "release-late-replace",
				reason: "release",
				...t.a.common,
			});
			assert.equal(refused.saved, false, "save fails on upload error");
			assert.equal(replaced, true, "upload hook replaced imagePath before failing");
			const mountInfo = readFileSync("/proc/self/mountinfo", "utf8");
			assert.equal(
				mountInfo.split("\n").some((line) => line.split(" ")[4] === wt),
				false,
				"late recovery leaves worktree detached instead of mounting the unverified replacement",
			);
			if (!refused.saved) {
				assert.match(refused.error.message, /left the worktree detached instead of mounting an unverified image/u);
			}
			assert.equal((await t.store.getHead("release-late-replace"))?.head.snapshotId, first.snapshotId);
		} finally {
			unregister();
		}
	}, 180_000);

	test("late recovery after an upload failure honors the read-only loop guard on the verified inode and never mounts RO", async () => {
		const t = await setUp("atomic-stack-release-late-ro-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-late-ro");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-late-ro");
		const marker = (await readChainMarker(await t.a.stateDir(wt)))!;
		const imagePath = marker.imagePath;
		writeFileSync(join(wt, "b.txt"), "b\n");
		// Hold the RO loop open with fd 4 + autoclear armed in one process so closing stdin drops fd 4 and releases
		// strictly our own attachment (zero separate detach-by-number subprocess).
		let roHolder: ReturnType<typeof spawn> | undefined;
		let roHolderClosed: Promise<number | null> | undefined;
		const unregister = registerSnapshotObjectStoreProvider("file", (parsed) => {
			if (parsed.storageType !== "local") throw new Error(`expected file storage, got ${parsed.storageType}`);
			const store = new LocalSnapshotObjectStore(parsed.rootDir, parsed.canonicalUrl);
			return Object.assign(store, {
				putIfAbsent: async () => {
					if (roHolder === undefined) {
						const child = spawn(
							systemProgram("sudo"),
							[
								"-n",
								systemProgram("sh"),
								"-c",
								'dev=$("$0" --read-only --find --show -- "$1") || exit 1; command exec 4<"$dev" || exit 1; "$0" --detach "$dev" || { exec 4<&-; exit 1; }; echo "$dev"; read line; exec 4<&-',
								systemProgram("losetup"),
								imagePath,
							],
							{ stdio: ["pipe", "pipe", "pipe"] },
						);
						roHolder = child;
						roHolderClosed = new Promise<number | null>((resolve) =>
							child.once("close", (code) => resolve(code)),
						);
						await new Promise<void>((resolve, reject) => {
							let out = "";
							let err = "";
							child.stdout.on("data", (d: Buffer) => {
								out += d.toString();
								if (out.includes("\n")) resolve();
							});
							child.stderr.on("data", (d: Buffer) => {
								err += d.toString();
							});
							child.once("close", (code) => {
								if (!out.includes("\n")) reject(new Error(`RO loop holder exited ${code}: ${err}`));
							});
						});
					}
					throw new Error("simulated upload failure while RO loop holds image");
				},
			});
		});
		try {
			const refused = await saveSnapshot({
				cwd: wt,
				chain: "release-late-ro",
				reason: "release",
				...t.a.common,
			});
			assert.equal(refused.saved, false, "save fails on upload error");
			assert.ok(roHolder !== undefined, "attached RO loop device before recovery remount");
			const mountInfo = readFileSync("/proc/self/mountinfo", "utf8");
			assert.equal(
				mountInfo.split("\n").some((line) => line.split(" ")[4] === wt),
				false,
				"read-only loop guard refuses recovery remount rather than mounting the worktree read-only",
			);
			if (!refused.saved) {
				assert.match(refused.error.message, /read-only/u);
			}
			assert.equal((await t.store.getHead("release-late-ro"))?.head.snapshotId, first.snapshotId);
		} finally {
			unregister();
			if (roHolder !== undefined) {
				roHolder.stdin?.end();
				const code = await roHolderClosed;
				assert.equal(code, 0, `RO loop holder exited cleanly (code=${code})`);
			}
		}
	}, 180_000);

	test("happy-path late recovery after an upload failure remounts the verified image read-write with unsaved edits intact", async () => {
		const t = await setUp("atomic-stack-release-late-happy-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-late-happy");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-late-happy");
		writeFileSync(join(wt, "keep.txt"), "keep-on-remount\n");
		let failUpload = true;
		const unregister = registerSnapshotObjectStoreProvider("file", (parsed) => {
			if (parsed.storageType !== "local") throw new Error(`expected file storage, got ${parsed.storageType}`);
			const store = new LocalSnapshotObjectStore(parsed.rootDir, parsed.canonicalUrl);
			const origPutIfAbsent = store.putIfAbsent.bind(store);
			return Object.assign(store, {
				putIfAbsent: async (...args: Parameters<typeof origPutIfAbsent>) => {
					if (failUpload) throw new Error("simulated transient upload failure");
					return await origPutIfAbsent(...args);
				},
			});
		});
		try {
			const refused = await saveSnapshot({
				cwd: wt,
				chain: "release-late-happy",
				reason: "release",
				...t.a.common,
			});
			assert.equal(refused.saved, false, "save fails on upload error");
			const mountLine = readFileSync("/proc/self/mountinfo", "utf8")
				.split("\n")
				.find((line) => line.split(" ")[4] === wt);
			assert.ok(mountLine !== undefined, "worktree was remounted after upload failure");
			assert.ok(mountLine.split(" ")[5]?.split(",").includes("rw"), `worktree mounted rw (${mountLine})`);
			assert.equal(readFileSync(join(wt, "keep.txt"), "utf8"), "keep-on-remount\n");
			writeFileSync(join(wt, "after-remount.txt"), "writable\n");
			assert.equal((await t.store.getHead("release-late-happy"))?.head.snapshotId, first.snapshotId);
			// Verify controller.mountedImagePath resolves the recovered mount (even when mounted via /proc/self/fd/<lfd>)
			// back to the real worktree image, and restoreSnapshot never mistakes it for an unrelated image (chain-conflict).
			const stateDir = await t.a.stateDir(wt);
			const marker = await readChainMarker(stateDir);
			assert.ok(marker?.imagePath !== undefined, "chain marker records image path");
			const builtIn = createDefaultMountController("linux");
			assert.equal(
				await builtIn.mountedImagePath!(wt),
				realpathSync(marker.imagePath),
				"mountedImagePath resolves recovered mount back to the real worktree image",
			);
			await assert.rejects(
				restoreSnapshot({ cwd: wt, chain: "release-late-happy", ...t.a.common }),
				(err: unknown) =>
					isSnapshotError(err) &&
					/already holds generation 1 of chain "release-late-happy", and it has unsaved changes/u.test(
						err.message,
					) &&
					!/\/proc\/self\/fd\//u.test(err.message),
				"restoreSnapshot on a recovered worktree must recognize the same image (never blaming /proc/self/fd)",
			);
			// Save while keeping the recovered mount active, then verify restoreSnapshot treats the natively
			// recovered mount as "current" (exercising restore.ts's same-head mountedImagePath check).
			failUpload = false;
			const mountedSave = await t.a.save(wt, "release-late-happy");
			assert.equal(mountedSave.saved, true);
			const currentRestore = await restoreSnapshot({ cwd: wt, chain: "release-late-happy", ...t.a.common });
			assert.equal(
				currentRestore.status,
				"current",
				`restoreSnapshot on a clean natively recovered mount must return current: ${JSON.stringify(currentRestore)}`,
			);
			// Verify autoclear is armed on the recovered mount: a follow-up release save must detach cleanly and succeed.
			const followUp = await t.a.save(wt, "release-late-happy", "release");
			assert.equal(followUp.saved, true);
			const afterFollowUp = readFileSync("/proc/self/mountinfo", "utf8");
			assert.equal(
				afterFollowUp.split("\n").some((line) => line.split(" ")[4] === wt),
				false,
				"recovered mount has autoclear so the next release save detaches cleanly",
			);
		} finally {
			unregister();
		}
	}, 180_000);

	test("a release save of an already-detached Linux worktree skips unmount, onDetached, and recovery remount", async () => {
		const t = await setUp("atomic-stack-already-detached-skip-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "already-detached-skip");
		writeFileSync(join(wt, "a.txt"), "a\n");
		await t.a.save(wt, "already-detached-skip");
		writeFileSync(join(wt, "b.txt"), "b\n");
		// Externally unmount the worktree so the release takes the already-detached Linux path.
		const unmounted = spawnSync(systemProgram("sudo"), ["-n", systemProgram("umount"), wt], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		assert.equal(unmounted.status, 0, `umount: ${unmounted.stderr?.toString()}`);
		let onDetachedCalls = 0;
		const saved = await saveSnapshotInternal({
			cwd: wt,
			chain: "already-detached-skip",
			reason: "release",
			onDetached: () => {
				onDetachedCalls += 1;
			},
			...t.a.common,
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.equal(onDetachedCalls, 0, "already-detached branch skips unmount and onDetached");
		const mountInfo = readFileSync("/proc/self/mountinfo", "utf8");
		assert.equal(
			mountInfo.split("\n").some((line) => line.split(" ")[4] === wt),
			false,
			"worktree stays detached",
		);
	}, 180_000);

	test("verifyMountedLinuxLoopIdentity accepts an exact whole-image RW mount and rejects mismatched backing inode", async () => {
		const loopDir = realpathSync(mkdtempSync(join(xfsRoot!, "atomic-stack-verify-mounted-")));
		const imgA = join(loopDir, "a.img");
		const imgB = join(loopDir, "b.img");
		const mnt = join(loopDir, "mnt");
		mkdirSync(mnt);
		let mounted = false;
		let safeToDelete = false;
		try {
			writeFileSync(imgA, "");
			writeFileSync(imgB, "");
			const mkfsA = spawnSync(systemProgram("mkfs.xfs"), ["-q", "-d", "file,size=320m", imgA], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			assert.equal(mkfsA.status, 0, `mkfs.xfs A: ${mkfsA.stderr?.toString()}`);
			const mkfsB = spawnSync(systemProgram("mkfs.xfs"), ["-q", "-d", "file,size=320m", imgB], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			assert.equal(mkfsB.status, 0, `mkfs.xfs B: ${mkfsB.stderr?.toString()}`);
			const stA = statSync(imgA, { bigint: true });
			const stB = statSync(imgB, { bigint: true });
			const m = spawnSync(
				systemProgram("sudo"),
				["-n", systemProgram("mount"), "-w", "-o", "loop,nouuid,nosuid,nodev,noatime", imgA, mnt],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			assert.equal(m.status, 0, `mount A: ${m.stderr?.toString()}`);
			mounted = true;
			assert.equal(
				await verifyMountedLinuxLoopIdentity(mnt, { dev: stA.dev, ino: stA.ino }),
				true,
				"accepts exact whole-image RW mount matching (dev, ino)",
			);
			assert.equal(
				await verifyMountedLinuxLoopIdentity(mnt, { dev: stB.dev, ino: stB.ino }),
				false,
				"rejects mismatched expected (dev, ino)",
			);
			const u = spawnSync(systemProgram("sudo"), ["-n", systemProgram("umount"), mnt], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			assert.equal(u.status, 0, `umount A: ${u.stderr?.toString()}`);
			mounted = false;
			safeToDelete = true;
		} finally {
			if (mounted) {
				const u = spawnSync(systemProgram("sudo"), ["-n", systemProgram("umount"), mnt], {
					stdio: ["ignore", "pipe", "pipe"],
				});
				if (u.status === 0) safeToDelete = true;
			}
			if (safeToDelete) rmSync(loopDir, { recursive: true, force: true });
		}
	}, 180_000);

	test("a release of a worktree unmounted here refuses, changing nothing, while another mount namespace still holds its file system", async () => {
		const t = await setUp("atomic-stack-release-unmounted-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-unmounted");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-unmounted");
		const data = randomBytes(256 * 1024);
		writeFileSync(join(wt, "late.bin"), data);
		const hold = join(t.root, "hold");
		mkdirSync(hold);
		const holder = spawn(
			systemProgram("sudo"),
			[
				"-n",
				systemProgram("unshare"),
				"--mount",
				"--propagation",
				"slave",
				systemProgram("sh"),
				"-c",
				'"$0" --bind "$1" "$1" && "$0" --make-private "$1" && "$0" --bind "$2" "$1" && echo ready && read line',
				systemProgram("mount"),
				hold,
				wt,
			],
			{ stdio: ["pipe", "pipe", "ignore"] },
		);
		const ended = new Promise<void>((done) => holder.once("exit", () => done()));
		try {
			await new Promise<void>((ready, reject) => {
				holder.stdout!.once("data", () => ready());
				holder.once("exit", () => reject(new Error("the namespace holder ended early")));
			});
			// Unmounted here, as a shell's `umount` does: the file system lives on in the holder's namespace.
			const unmounted = spawnSync(systemProgram("sudo"), ["-n", systemProgram("umount"), wt]);
			assert.equal(unmounted.status, 0, unmounted.stderr?.toString());
			const refused = await saveSnapshot({ cwd: wt, chain: "release-unmounted", reason: "release", ...t.a.common });
			assert.equal(refused.saved, false, "the image could still change");
			if (refused.saved) throw new Error("unreachable");
			assert.equal(refused.error.code, "busy");
			assert.match(
				refused.error.message,
				/^The worktree at ".+" isn't mounted here, but Atomic can't confirm that no loop device still holds its image ".+": it may still be mounted in another mount namespace, where it can still change\. Nothing was saved and nothing was changed\. See which loop devices read it with `sudo losetup -j .+`, stop the programs that keep it mounted, then run the command again\.$/u,
			);
			assert.equal(
				(await t.store.getHead("release-unmounted"))?.head.snapshotId,
				first.snapshotId,
				"the head didn't move",
			);
		} finally {
			holder.stdin!.end();
			await ended;
		}
		// Once that namespace ends, so does the file system, with every write in the image: the release saves it.
		await t.a.save(wt, "release-unmounted", "release");
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "release-unmounted", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.ok(readFileSync(join(woken, "late.bin")).equals(data), "the write made before the unmount is saved");
	}, 180_000);

	test("a release whose flush fails refuses, changing nothing", async () => {
		const t = await setUp("atomic-stack-release-flush-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "release-flush");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "release-flush");
		writeFileSync(join(wt, "late.txt"), "late\n");
		// A file system that is already frozen can't be frozen again: the flush's freeze fails.
		const frozen = spawnSync(systemProgram("sudo"), ["-n", systemProgram("fsfreeze"), "-f", wt]);
		assert.equal(frozen.status, 0, frozen.stderr?.toString());
		let refused: Awaited<ReturnType<typeof saveSnapshot>>;
		try {
			refused = await saveSnapshot({ cwd: wt, chain: "release-flush", reason: "release", ...t.a.common });
		} finally {
			spawnSync(systemProgram("sudo"), ["-n", systemProgram("fsfreeze"), "-u", wt], { stdio: "ignore" });
		}
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "io");
		const message = refused.error.message;
		assert.ok(
			message.startsWith(
				`Atomic couldn't write the worktree's latest changes at "${wt}" to its image before detaching it (`,
			),
			message,
		);
		assert.ok(
			message.endsWith(". Nothing was saved and the worktree is still mounted. Run the command again."),
			message,
		);
		assert.equal(readFileSync(join(wt, "late.txt"), "utf8"), "late\n", "the worktree is still mounted");
		assert.equal((await t.store.getHead("release-flush"))?.head.snapshotId, first.snapshotId, "the head didn't move");
		// Nothing was left frozen or detached: the next release saves.
		await t.a.save(wt, "release-flush", "release");
	}, 180_000);

	test("a process that only saves ends once its saves are stored, a turn-end save and then a release", async () => {
		const t = await setUp("atomic-stack-own-process-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "own-process");
		// Nothing else runs in the saving process, as with `atomic snapshots save` or a script that awaits one save: if
		// a save waits on something that doesn't keep the process running, the process ends before the save is stored.
		const script = join(t.root, "save.mjs");
		writeFileSync(
			script,
			[
				NODE_TS_SOURCE_HOOK,
				'import { writeFileSync } from "node:fs";',
				'import { join } from "node:path";',
				`const { saveSnapshot } = await import(${JSON.stringify(SNAPSHOTS_MODULE)});`,
				`const options = ${JSON.stringify({ cwd: wt, chain: "own-process", ...t.a.common })};`,
				'for (const reason of ["turn-end", "release"]) {',
				'\twriteFileSync(join(options.cwd, reason + ".txt"), reason + "\\n");',
				"\tconst saved = await saveSnapshot({ ...options, reason });",
				"\tconsole.log(JSON.stringify({ reason, generation: saved.saved ? saved.generation : saved.error.message }));",
				"}",
			].join("\n"),
		);
		const child = spawnSync(process.execPath, [script], {
			encoding: "utf8",
			timeout: 120_000,
			env: { ...process.env, ATOMIC_CODING_AGENT_DIR: t.a.common.agentDir },
		});
		assert.equal(child.signal, null, `the saving process didn't end by itself: ${child.stderr}`);
		assert.equal(child.status, 0, `the saving process ended before its saves were stored: ${child.stderr}`);
		assert.deepEqual(
			child.stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
			[
				{ reason: "turn-end", generation: 1 },
				{ reason: "release", generation: 2 },
			],
		);
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "own-process", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.equal(readFileSync(join(woken, "release.txt"), "utf8"), "release\n");
	}, 180_000);

	test("each wake, write and save cycle adds one layer, and a save right after a wake makes no generation", async () => {
		const t = await setUp("atomic-stack-wake-xfs-");
		const first = t.mount("wt-0");
		await t.init(first, "wake");
		// Mounting a woken image rewrites about 2 MB of XFS log, which the next save's layer carries: a file that
		// stays keeps one diff against the base large enough that five wakes don't start the stack over.
		writeFileSync(join(first, "keep.bin"), Buffer.alloc(16 * 1024 * 1024, 0x30));
		writeFileSync(join(first, "cycle-0.txt"), "0\n");
		const ids = [(await t.a.save(first, "wake", "release")).snapshotId];
		for (let cycle = 1; cycle <= 5; cycle += 1) {
			const wt = t.mount(`wt-${cycle}`);
			const woke = await restoreSnapshot({ cwd: wt, chain: "wake", ...t.a.common });
			assert.equal(woke.status, "restored", JSON.stringify(woke));
			assert.equal(readFileSync(join(wt, `cycle-${cycle - 1}.txt`), "utf8"), `${cycle - 1}\n`);
			const idle = await t.a.save(wt, "wake");
			assert.equal(idle.unchanged, true, `the save right after wake ${cycle} is unchanged`);
			assert.equal(idle.snapshotId, ids.at(-1));
			writeFileSync(join(wt, `cycle-${cycle}.txt`), `${cycle}\n`);
			const saved = await t.a.save(wt, "wake", "release");
			ids.push(saved.snapshotId);
			const layers = manifestLayers(await manifestOf(t.store, saved.snapshotId));
			// One more layer per cycle, starting over past MAX_STACK_LAYERS_WRITTEN.
			assert.equal(layers.length, (cycle % MAX_STACK_LAYERS_WRITTEN) + 1, `cycle ${cycle} adds one layer`);
		}
		await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
		const last = t.mount("wt-last");
		const woke = await restoreSnapshot({ cwd: last, chain: "wake", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		for (let cycle = 0; cycle <= 5; cycle += 1) {
			assert.equal(readFileSync(join(last, `cycle-${cycle}.txt`), "utf8"), `${cycle}\n`);
		}
	}, 300_000);

	test("a write made right after a wake is saved, never reported unchanged", async () => {
		const t = await setUp("atomic-stack-wake-write-xfs-");
		const first = t.mount("wt-a");
		await t.init(first, "wake-write");
		writeFileSync(join(first, "a.txt"), "a\n");
		const saved = await t.a.save(first, "wake-write", "release");
		const wt = t.mount("wt-b");
		const woke = await restoreSnapshot({ cwd: wt, chain: "wake-write", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		// The wake keeps only the copy it took before mounting: exactly the head's image. A copy taken after the mount
		// could hold a write made before it, which then would never count as unsaved.
		const stateDir = await t.a.stateDir(wt);
		const binding = JSON.parse(readFileSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), "utf8")) as {
			parent?: string;
			idle?: string;
		};
		assert.equal(binding.idle, undefined, "no copy of the mounted image");
		assert.ok(binding.parent);
		assert.equal(
			sha256File(join(stateDir, binding.parent)),
			(await manifestOf(t.store, saved.snapshotId)).diff.targetRawSha256,
			"the kept copy is the head's image byte for byte",
		);
		writeFileSync(join(wt, "right-after-wake.txt"), "written as the wake finished\n");
		const head = await snapshotHead({ cwd: wt, chain: "wake-write", ...t.a.common });
		assert.equal(head.saved, false, "the write is unsaved");
		const next = await t.a.save(wt, "wake-write");
		assert.equal(next.unchanged, false);
		assert.equal(next.generation, saved.generation + 1);
		await assertGenerationsRebuild(t.store, [next.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 180_000);

	test("a stack that would pass snapshots.maxDiffBytes is stored as one diff, and wakes under the same setting", async () => {
		const maxDiffBytes = 10 * 1024 * 1024;
		const t = await setUp("atomic-stack-max-xfs-", { maxDiffBytes });
		const wt = t.mount("wt");
		await t.init(wt, "max");
		writeFileSync(join(wt, "big.bin"), Buffer.alloc(4 * 1024 * 1024, 0x40));
		const ids = [(await t.a.save(wt, "max")).snapshotId];
		// Rewriting the 4 MiB keeps the stack within twice one diff, but its layers would hold more than the setting.
		writeFileSync(join(wt, "big.bin"), Buffer.alloc(4 * 1024 * 1024, 0x41), { flag: "r+" });
		const rewritten = await t.a.save(wt, "max", "release");
		ids.push(rewritten.snapshotId);
		assert.equal((await manifestOf(t.store, rewritten.snapshotId)).version, 3);
		const woke = await restoreSnapshot({ cwd: t.mount("wt-woken"), chain: "max", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 180_000);

	test.skipIf(otherFileSystemRoot === undefined)(
		"with the base cache on another file system, every save stores one diff against the base",
		async () => {
			const otherFileSystem = mkdtempSync(join(otherFileSystemRoot!, "atomic-stack-bases-"));
			tempDirs.push(otherFileSystem);
			const t = await setUp("atomic-stack-bases-xfs-", { baseCacheDir: otherFileSystem });
			const wt = t.mount("wt");
			await t.init(wt, "bases");
			const ids: string[] = [];
			for (const name of ["a.txt", "b.txt", "c.txt"]) {
				writeFileSync(join(wt, name), `${name}\n`);
				const saved = await t.a.save(wt, "bases");
				ids.push(saved.snapshotId);
				assert.equal((await manifestOf(t.store, saved.snapshotId)).version, 3, name);
			}
			await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
		},
		180_000,
	);

	test("a collection that runs while a save stacks on layers retention dropped keeps every layer", async () => {
		const t = await setUp("atomic-stack-gc-xfs-", { keepGenerations: 2 });
		const wt = t.mount("wt");
		await t.init(wt, "gc");
		for (const name of ["a.txt", "b.txt", "c.txt"]) {
			writeFileSync(join(wt, name), `${name}\n`);
			await t.a.save(wt, "gc");
		}
		// Every object is past the grace period, and one no generation names gives the collection something to delete.
		const orphan = Buffer.from("named by no generation\n");
		const orphanSha = createHash("sha256").update(orphan).digest("hex");
		await t.store.putIfAbsent(dataObjectKey(orphanSha), orphan, { sha256: orphanSha, size: orphan.byteLength });
		const longAgo = new Date(Date.now() - 4 * 3600 * 1000);
		const backdate = (dir: string): void => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) backdate(path);
				else utimesSync(path, longAgo, longAgo);
			}
		};
		backdate(join(t.storeDir, "data"));

		// The collection marks, then waits before it deletes anything while the save publishes generation 4.
		let reachedDelete!: () => void;
		const atDelete = new Promise<void>((resolveReached) => {
			reachedDelete = resolveReached;
		});
		let release!: () => void;
		const released = new Promise<void>((resolveReleased) => {
			release = resolveReleased;
		});
		const pausing = new Proxy(t.store, {
			get(target, property, receiver) {
				if (property === "deleteMany") {
					return async (...args: Parameters<SnapshotObjectStore["deleteMany"]>) => {
						reachedDelete();
						await released;
						return target.deleteMany(...args);
					};
				}
				const value = Reflect.get(target, property, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const collecting = collectSnapshotStoreGarbage(pausing, { graceSeconds: 1800 });
		let saved: Awaited<ReturnType<typeof t.a.save>>;
		try {
			const first = await Promise.race([
				atDelete.then(() => "paused" as const),
				collecting.then(() => "finished" as const),
			]);
			assert.equal(first, "paused", "the collection marked and reached its delete step");
			writeFileSync(join(wt, "d.txt"), "d\n");
			saved = await t.a.save(wt, "gc");
		} finally {
			release();
			await collecting.catch(() => {});
		}
		const collected = await collecting;

		assert.ok(collected.deleted.includes(dataObjectKey(orphanSha)), "the collection deleted what nothing names");
		const layers = manifestLayers(await manifestOf(t.store, saved.snapshotId));
		assert.equal(layers.length, 4);
		for (const chunk of layers.flatMap((layer) => layer.chunks)) {
			assert.ok(!collected.deleted.includes(chunk.dataKey), `${chunk.dataKey} was kept`);
			assert.ok(await t.store.head(chunk.dataKey), `${chunk.dataKey} is still stored`);
		}
		await assertGenerationsRebuild(t.store, [saved.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
		const woke = await restoreSnapshot({ cwd: t.mount("wt-woken"), chain: "gc", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
	}, 180_000);

	test("a layer that would make the manifest bigger than a save writes is stored as one diff, which restores", async () => {
		const t = await setUp("atomic-stack-manifest-limit-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "limit");
		writeFileSync(join(wt, "a.txt"), "a\n");
		await t.a.save(wt, "limit");
		writeFileSync(join(wt, "b.txt"), "b\n");
		const stacked = await t.a.save(wt, "limit");
		const stackedBytes = statSync(join(t.storeDir, "manifests", `${stacked.snapshotId}.json`)).size;
		assert.equal((await manifestOf(t.store, stacked.snapshotId)).version, 4);
		// Room for the head's manifest, but not for what one more layer could add to it.
		manifestWriteLimit.bytes = stackedBytes + 2048;
		writeFileSync(join(wt, "c.txt"), "c\n");
		const reset = await t.a.save(wt, "limit");
		assert.equal((await manifestOf(t.store, reset.snapshotId)).version, 3, "one diff against the base");
		assert.ok(statSync(join(t.storeDir, "manifests", `${reset.snapshotId}.json`)).size <= manifestWriteLimit.bytes);
		await assertGenerationsRebuild(t.store, [reset.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "limit", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.equal(readFileSync(join(woken, "c.txt"), "utf8"), "c\n");
	}, 180_000);

	test("a save whose one diff would make a manifest bigger than a save writes is refused, and the head stays", async () => {
		const t = await setUp("atomic-stack-manifest-refused-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "refused");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "refused");
		const manifests = readdirSync(join(t.storeDir, "manifests")).sort();
		manifestWriteLimit.bytes = 1024;
		writeFileSync(join(wt, "b.txt"), "b\n");
		const refused = await saveSnapshot({ cwd: wt, chain: "refused", reason: "turn-end", ...t.a.common });
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "image-too-large");
		assert.equal(refused.error.retryable, false);
		assert.match(
			refused.error.message,
			/more than one save can record, so nothing was saved; the last saved generation and every one before it stay restorable/u,
		);
		assert.equal((await t.store.getHead("refused"))?.head.snapshotId, first.snapshotId, "the head didn't move");
		assert.deepEqual(readdirSync(join(t.storeDir, "manifests")).sort(), manifests, "no manifest was stored");
		manifestWriteLimit.bytes = undefined;
		const saved = await t.a.save(wt, "refused");
		assert.equal(saved.generation, first.generation + 1);
	}, 180_000);

	test("a rollback or fork whose manifest would be bigger than a save writes is refused, and the chain stays", async () => {
		const t = await setUp("atomic-stack-manifest-rollback-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "back");
		writeFileSync(join(wt, "a.txt"), "first\n");
		const first = await t.a.save(wt, "back");
		writeFileSync(join(wt, "a.txt"), "second\n");
		const second = await t.a.save(wt, "back");
		manifestWriteLimit.bytes = 1024;
		const mountId = (): string | undefined =>
			readFileSync("/proc/self/mountinfo", "utf8")
				.split("\n")
				.find((line) => line.split(" ")[4] === wt)
				?.split(" ")[0];
		const mountedBefore = mountId();
		assert.ok(mountedBefore !== undefined, "the worktree is mounted");
		const rolledBack = await restoreSnapshot({
			cwd: wt,
			chain: "back",
			generation: first.generation,
			...t.a.common,
		});
		assert.ok(rolledBack.status === "conversation-only" && rolledBack.why === "error", JSON.stringify(rolledBack));
		assert.equal(rolledBack.error?.code, "image-too-large");
		assert.match(
			rolledBack.message,
			/^Rolling back to generation 1 would record .*so the chain and the worktree are unchanged/u,
		);
		assert.equal(mountId(), mountedBefore, "the worktree was never detached or mounted again");
		assert.equal((await t.store.getHead("back"))?.head.snapshotId, second.snapshotId);
		assert.equal(readFileSync(join(wt, "a.txt"), "utf8"), "second\n", "the worktree keeps its files");
		const forked = await forkSnapshot({
			fromChain: "back",
			generation: second.generation,
			chain: "back-fork",
			into: t.mount("wt-fork"),
			...t.a.common,
		}).catch((error: unknown) => error);
		assert.ok(isSnapshotError(forked), JSON.stringify(forked));
		assert.equal(forked.code, "image-too-large");
		assert.match(forked.message, /so nothing was forked/u);
		assert.equal(await t.store.getHead("back-fork"), undefined);
	}, 180_000);

	test("a layer of dense writes keeps snapshots.chunkSizeBytes, whatever its size, and rebuilds byte for byte", async () => {
		for (const chunkSizeBytes of [undefined, 256 * 1024]) {
			const t = await setUp("atomic-stack-dense-xfs-", chunkSizeBytes === undefined ? {} : { chunkSizeBytes });
			const wt = t.mount("wt");
			await t.init(wt, "dense");
			// One diff against the base large enough that a dense 32 MiB layer still stacks on it.
			writeFileSync(join(wt, "keep.bin"), randomBytes(48 * 1024 * 1024));
			const ids = [(await t.a.save(wt, "dense")).snapshotId];
			writeFileSync(join(wt, "dense.bin"), randomBytes(32 * 1024 * 1024));
			const saved = await t.a.save(wt, "dense");
			ids.push(saved.snapshotId);
			const layers = manifestLayers(await manifestOf(t.store, saved.snapshotId));
			assert.equal(layers.length, 2, "one layer for the dense writes");
			// Its chunks are already full: 64 MiB ones would buy a wake nothing and hold more in memory at once.
			assert.equal(layers[1]!.chunkSizeBytes, chunkSizeBytes ?? 8 * 1024 * 1024);
			await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
		}
	}, 240_000);

	test("a save of thousands of scattered block writes still stacks, and rebuilds byte for byte", async () => {
		const t = await setUp("atomic-stack-scattered-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "scattered");
		const file = join(wt, "table.db");
		writeFileSync(file, Buffer.alloc(64 * 1024 * 1024, 0x20));
		const ids = [(await t.a.save(wt, "scattered")).snapshotId];
		// 8,000 single 4 KiB blocks across 16,384, no two adjacent: as many ranges as blocks.
		const fd = openSync(file, "r+");
		try {
			for (let i = 0; i < 8000; i += 1) {
				const block = ((i * 7919) % 8192) * 2;
				writeSync(fd, Buffer.alloc(4096, (i % 250) + 1), 0, 4096, block * 4096);
			}
		} finally {
			closeSync(fd);
		}
		const saved = await t.a.save(wt, "scattered");
		ids.push(saved.snapshotId);
		const layers = manifestLayers(await manifestOf(t.store, saved.snapshotId));
		assert.equal(layers.length, 2, "one layer for the scattered writes");
		assert.ok(layers[1]!.rangeCount >= 8000, `${layers[1]!.rangeCount} ranges`);
		await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 180_000);

	test("a layer of writes spread thinly across the image is stored in 64 MiB chunks, and a wake restores it", async () => {
		// The base holds a 384 MiB file preallocated across the image; the worktree rewrites 4,000 single blocks of it.
		const t = await setUp("atomic-stack-spread-xfs-", {}, (mp) => {
			const preallocated = spawnSync(systemProgram("fallocate"), [
				"-l",
				String(384 * 1024 * 1024),
				join(mp, "table.db"),
			]);
			assert.equal(preallocated.status, 0, preallocated.stderr?.toString());
		});
		const wt = t.mount("wt");
		await t.init(wt, "spread");
		const file = join(wt, "table.db");
		const ids = [(await t.a.save(wt, "spread")).snapshotId];
		const fd = openSync(file, "r+");
		try {
			for (let i = 0; i < 4000; i += 1) {
				writeSync(fd, Buffer.alloc(4096, (i % 250) + 1), 0, 4096, ((i * 7919) % 98304) * 4096);
			}
		} finally {
			closeSync(fd);
		}
		const saved = await t.a.save(wt, "spread");
		ids.push(saved.snapshotId);
		const layers = manifestLayers(await manifestOf(t.store, saved.snapshotId));
		assert.equal(layers.length, 2, "one layer for the spread writes");
		// The one diff against the base keeps 8 MiB chunks; the layer is stored in 64 MiB ones, at most one for each
		// 64 MiB of the 512 MiB image, so a wake makes a few large requests instead of one per 8 MiB it touches.
		assert.equal(layers[0]!.chunkSizeBytes, 8 * 1024 * 1024);
		assert.equal(layers[1]!.chunkSizeBytes, 64 * 1024 * 1024);
		assert.ok(layers[1]!.chunks.length <= 8, `${layers[1]!.chunks.length} chunks`);
		await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "spread", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.ok(readFileSync(join(woken, "table.db")).equals(readFileSync(file)), "the wake restores the file");
	}, 240_000);

	test("a stacked save checks the layers under it once per grace period, and stores one diff when one is gone", async () => {
		const t = await setUp("atomic-stack-lower-check-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "lower");
		writeFileSync(join(wt, "a.bin"), Buffer.alloc(1024 * 1024, 0x61));
		const first = await t.a.save(wt, "lower");
		writeFileSync(join(wt, "b.txt"), "b\n");
		await t.a.save(wt, "lower");
		// Deleted outside Atomic: a chunk of the first layer.
		rmSync(join(t.storeDir, ...(await manifestOf(t.store, first.snapshotId)).diff.chunks[0]!.dataKey.split("/")));
		const bindingPath = join(await t.a.stateDir(wt), CHECKPOINT_BINDING_FILENAME);

		// Checked within the grace period: the save stacks without looking.
		writeFileSync(join(wt, "c.txt"), "c\n");
		const unchecked = await t.a.save(wt, "lower");
		assert.equal(manifestLayers(await manifestOf(t.store, unchecked.snapshotId)).length, 3);

		// Past it, the save checks, finds the chunk gone, and stores one diff against the base.
		const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
		writeFileSync(
			bindingPath,
			JSON.stringify({ ...JSON.parse(readFileSync(bindingPath, "utf8")), lowerLayersCheckedAt: twoHoursAgo }),
		);
		writeFileSync(join(wt, "d.txt"), "d\n");
		const checked = await t.a.save(wt, "lower");
		assert.equal((await manifestOf(t.store, checked.snapshotId)).version, 3);
		await assertGenerationsRebuild(t.store, [checked.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
		const after = JSON.parse(readFileSync(bindingPath, "utf8")) as { lowerLayersCheckedAt: string };
		assert.ok(Date.parse(after.lowerLayersCheckedAt) > Date.parse(twoHoursAgo), "a full save starts a checked stack");
	}, 180_000);

	test("the check of the layers under a save asks storage whether each is there with its own question, where it has one", async () => {
		// Storage that answers `exists` (a one-byte read on a pooled connection in the cloud stores), recording what it's asked.
		const asked: string[] = [];
		const unregister = registerSnapshotObjectStoreProvider("file", (parsed) => {
			if (parsed.storageType !== "local") throw new Error(`expected file storage, got ${parsed.storageType}`);
			const store = new LocalSnapshotObjectStore(parsed.rootDir, parsed.canonicalUrl);
			return Object.assign(store, {
				exists: async (key: string, options?: { readonly signal?: AbortSignal }) => {
					asked.push(key);
					return (await store.head(key, options)) !== undefined;
				},
			});
		});
		try {
			const t = await setUp("atomic-stack-lower-exists-xfs-");
			const wt = t.mount("wt");
			await t.init(wt, "exists");
			writeFileSync(join(wt, "a.bin"), Buffer.alloc(1024 * 1024, 0x61));
			await t.a.save(wt, "exists");
			writeFileSync(join(wt, "b.txt"), "b\n");
			const head = await t.a.save(wt, "exists");
			const lowerKeys = [
				...new Set(
					manifestLayers(await manifestOf(t.store, head.snapshotId)).flatMap((layer) =>
						layer.chunks.map((chunk) => chunk.dataKey),
					),
				),
			].sort();
			assert.ok(lowerKeys.length > 0);
			const bindingPath = join(await t.a.stateDir(wt), CHECKPOINT_BINDING_FILENAME);
			writeFileSync(
				bindingPath,
				JSON.stringify({
					...JSON.parse(readFileSync(bindingPath, "utf8")),
					lowerLayersCheckedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
				}),
			);
			writeFileSync(join(wt, "c.txt"), "c\n");
			asked.length = 0;
			const stacked = await t.a.save(wt, "exists");
			assert.equal(manifestLayers(await manifestOf(t.store, stacked.snapshotId)).length, 3, "every layer was there");
			// Every chunk of every layer under the save, each asked about, and nothing else.
			assert.deepEqual([...new Set(asked)].sort(), lowerKeys);
		} finally {
			unregister();
		}
	}, 180_000);

	test("a check of the layers under a save that can't read storage fails the save with storage's error and keeps the copy", async () => {
		const t = await setUp("atomic-stack-lower-unreadable-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "unreadable");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "unreadable");
		writeFileSync(join(wt, "b.txt"), "b\n");
		await t.a.save(wt, "unreadable");
		const bindingPath = join(await t.a.stateDir(wt), CHECKPOINT_BINDING_FILENAME);
		writeFileSync(
			bindingPath,
			JSON.stringify({
				...JSON.parse(readFileSync(bindingPath, "utf8")),
				lowerLayersCheckedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
			}),
		);
		const lowerKey = (await manifestOf(t.store, first.snapshotId)).diff.chunks[0]!.dataKey;
		const lowerFolder = dirname(join(t.storeDir, ...lowerKey.split("/")));
		chmodSync(lowerFolder, 0o000);
		try {
			writeFileSync(join(wt, "c.txt"), "c\n");
			const failed = await saveSnapshot({ cwd: wt, chain: "unreadable", reason: "turn-end", ...t.a.common });
			assert.equal(failed.saved, false, "the save doesn't stack unchecked, nor start over");
			if (failed.saved) throw new Error("unreachable");
			assert.equal(failed.error.code, "access-denied", "storage's own error, as for any other read");
		} finally {
			chmodSync(lowerFolder, 0o755);
		}
		assert.ok(existsSync(bindingPath), "the copy is kept");
		const saved = await t.a.save(wt, "unreadable");
		assert.equal(manifestLayers(await manifestOf(t.store, saved.snapshotId)).length, 3);
	}, 180_000);

	test("a full save lets cleanup free the bytes of a file deleted since, on the same chain", async () => {
		const t = await setUp("atomic-stack-full-xfs-", { keepGenerations: 1 });
		const wt = t.mount("wt");
		await t.init(wt, "full");
		const marker = Buffer.from("PLANTED-SECRET-0123456789abcdef!");
		writeFileSync(join(wt, "secret.bin"), Buffer.concat(Array.from({ length: 32 * 1024 }, () => marker)));
		await t.a.save(wt, "full");
		writeFileSync(join(wt, "other.txt"), "kept\n");
		const stacked = await t.a.save(wt, "full");
		assert.equal(manifestLayers(await manifestOf(t.store, stacked.snapshotId)).length, 2);
		rmSync(join(wt, "secret.bin"));
		trimWorktree(wt);
		// A turn's own save stores the deletion as one more layer: the layers under it still hold the file.
		const autosaved = await t.a.save(wt, "full");
		assert.equal(manifestLayers(await manifestOf(t.store, autosaved.snapshotId)).length, 3);

		// Nothing was written since, and a full save still starts the stack over.
		const full = await saveSnapshot({
			cwd: wt,
			chain: "full",
			reason: "turn-end",
			full: true,
			verifyTarget: true,
			...t.a.common,
		});
		assert.equal(full.saved, true, full.saved ? "" : full.error.message);
		if (!full.saved) throw new Error("unreachable");
		assert.equal(full.unchanged, false);
		assert.equal(full.generation, autosaved.generation + 1);
		assert.equal((await manifestOf(t.store, full.snapshotId)).version, 3, "one diff against the base");
		await collectSnapshotStoreGarbage(t.store, { graceSeconds: 0, noActiveWriters: true });

		assert.deepEqual(
			objectsHolding(join(t.storeDir, "data"), marker),
			[],
			"no stored object holds the deleted file's bytes",
		);
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "full", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.equal(existsSync(join(woken, "secret.bin")), false);
		assert.equal(readFileSync(join(woken, "other.txt"), "utf8"), "kept\n");
		await assertGenerationsRebuild(t.store, [full.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 180_000);

	test("one diff changed in more places than a record can list merges its nearest ranges, and saves and restores", async () => {
		// The base holds a 64 MiB file; the worktree rewrites 4,000 single blocks of it, no two adjacent.
		const t = await setUp("atomic-stack-merge-xfs-", {}, (mp) =>
			writeFileSync(join(mp, "table.db"), Buffer.alloc(64 * 1024 * 1024, 0x20)),
		);
		const wt = t.mount("wt");
		await t.init(wt, "merge");
		const fd = openSync(join(wt, "table.db"), "r+");
		try {
			for (let i = 0; i < 4000; i += 1) {
				writeSync(fd, Buffer.alloc(4096, (i % 250) + 1), 0, 4096, ((i * 7919) % 8192) * 2 * 4096);
			}
		} finally {
			closeSync(fd);
		}
		// Less room than the 4,000 ranges take listed one by one.
		manifestWriteLimit.bytes = 120 * 1024;
		const saved = await t.a.save(wt, "merge");
		const manifest = await manifestOf(t.store, saved.snapshotId);
		assert.equal(manifest.version, 3);
		assert.ok(manifest.diff.rangeCount < 4000, `${manifest.diff.rangeCount} ranges, merged`);
		assert.ok(statSync(join(t.storeDir, "manifests", `${saved.snapshotId}.json`)).size <= manifestWriteLimit.bytes);
		await assertGenerationsRebuild(t.store, [saved.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
		manifestWriteLimit.bytes = undefined;
		const woken = t.mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "merge", ...t.a.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.ok(readFileSync(join(woken, "table.db")).equals(readFileSync(join(wt, "table.db"))));
	}, 240_000);

	test("the earlier generations keepGenerations drops leave a save's record room to merge its ranges", async () => {
		// The base holds a 64 MiB file; a chain of small saves lists 9 KiB of earlier generations.
		const t = await setUp("atomic-stack-merge-kept-xfs-", {}, (mp) =>
			writeFileSync(join(mp, "table.db"), Buffer.alloc(64 * 1024 * 1024, 0x20)),
		);
		const wt = t.mount("wt");
		await t.init(wt, "kept");
		let head = await t.a.save(wt, "kept");
		for (
			let i = 0;
			Buffer.byteLength(JSON.stringify((await manifestOf(t.store, head.snapshotId)).history ?? [])) < 9 * 1024;
			i += 1
		) {
			assert.ok(i < 60, "the history grows with each save");
			writeFileSync(join(wt, "note.txt"), `${i}\n`);
			head = await t.a.save(wt, "kept");
		}
		const fd = openSync(join(wt, "table.db"), "r+");
		try {
			for (let i = 0; i < 4000; i += 1) {
				writeSync(fd, Buffer.alloc(4096, (i % 250) + 1), 0, 4096, ((i * 7919) % 8192) * 2 * 4096);
			}
		} finally {
			closeSync(fd);
		}
		// Too little room for the 4,000 ranges, and none left beside the earlier generations; keeping only the newest
		// generation lists none of them.
		manifestWriteLimit.bytes = 72 * 1024;
		const saved = await saveSnapshot({
			cwd: wt,
			chain: "kept",
			reason: "turn-end",
			verifyTarget: true,
			...t.a.common,
			snapshots: { ...t.a.snapshots, keepGenerations: 1 },
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		const manifest = await manifestOf(t.store, saved.snapshotId);
		assert.equal(manifest.version, 3);
		assert.equal(manifest.history, undefined);
		assert.ok(manifest.diff.rangeCount < 4000, `${manifest.diff.rangeCount} ranges, merged`);
		assert.ok(statSync(join(t.storeDir, "manifests", `${saved.snapshotId}.json`)).size <= manifestWriteLimit.bytes);
		await assertGenerationsRebuild(t.store, [saved.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 300_000);

	test("a merge never writes more than the save's room check measured, so a save that would need more is refused", async () => {
		// The base holds a 64 MiB file; the worktree rewrites 4,000 single blocks of it, no two adjacent.
		const t = await setUp("atomic-stack-merge-room-xfs-", {}, (mp) =>
			writeFileSync(join(mp, "table.db"), Buffer.alloc(64 * 1024 * 1024, 0x20)),
		);
		const wt = t.mount("wt");
		await t.init(wt, "room");
		const first = await t.a.save(wt, "room");
		const fd = openSync(join(wt, "table.db"), "r+");
		try {
			for (let i = 0; i < 4000; i += 1) {
				writeSync(fd, Buffer.alloc(4096, (i % 250) + 1), 0, 4096, ((i * 7919) % 8192) * 2 * 4096);
			}
		} finally {
			closeSync(fd);
		}
		// Less room than the 4,000 ranges take listed one by one, and a room check that measured 1 MiB, less than the
		// unmerged diff.
		manifestWriteLimit.bytes = 120 * 1024;
		measuredSaveWrites.bytes = 1024 * 1024;
		const refused = await saveSnapshot({ cwd: wt, chain: "room", reason: "turn-end", ...t.a.common });
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "image-too-large");
		assert.equal((await t.store.getHead("room"))?.head.snapshotId, first.snapshotId, "the head didn't move");
		// With the room it measures, the same save merges and lands.
		measuredSaveWrites.bytes = undefined;
		const saved = await t.a.save(wt, "room");
		const manifest = await manifestOf(t.store, saved.snapshotId);
		assert.equal(manifest.version, 3);
		assert.ok(manifest.diff.rangeCount < 4000, `${manifest.diff.rangeCount} ranges, merged`);
	}, 300_000);

	test("with a separate base storage, a save never merges across the base's bytes into snapshot storage", async () => {
		// The base holds a 64 MiB file of a marker only the base storage has; the worktree rewrites 4,000 single blocks
		// of it, no two adjacent, so the marker stays between every two.
		const marker = Buffer.from("BASE-ONLY-MARKER-0123456789abcd!");
		const t = await setUp("atomic-stack-merge-base-store-xfs-", { separateBaseStorage: true }, (mp) =>
			writeFileSync(join(mp, "table.db"), Buffer.concat(Array.from({ length: 2 * 1024 * 1024 }, () => marker))),
		);
		assert.notDeepEqual(objectsHolding(join(t.root, "base-store"), marker), [], "the base storage holds the marker");
		const wt = t.mount("wt");
		await t.init(wt, "base-store");
		const fd = openSync(join(wt, "table.db"), "r+");
		try {
			for (let i = 0; i < 4000; i += 1) {
				writeSync(fd, Buffer.alloc(4096, (i % 250) + 1), 0, 4096, ((i * 7919) % 8192) * 2 * 4096);
			}
		} finally {
			closeSync(fd);
		}
		// Less room than the 4,000 ranges take listed one by one: only merging could fit them.
		manifestWriteLimit.bytes = 120 * 1024;
		const refused = await saveSnapshot({ cwd: wt, chain: "base-store", reason: "turn-end", ...t.a.common });
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "image-too-large");
		assert.deepEqual(objectsHolding(t.storeDir, marker), [], "snapshot storage holds none of the base's bytes");
	}, 300_000);

	test("one diff whose record fits keeps every range, however many chunks the rest of the image has", async () => {
		// The base holds a 16 MiB file; the worktree rewrites 1,500 single blocks of it, no two adjacent, within two or
		// three of the image's 64 chunks.
		const t = await setUp("atomic-stack-merge-fits-xfs-", {}, (mp) =>
			writeFileSync(join(mp, "table.db"), Buffer.alloc(16 * 1024 * 1024, 0x20)),
		);
		const wt = t.mount("wt");
		await t.init(wt, "fits");
		const fd = openSync(join(wt, "table.db"), "r+");
		try {
			for (let i = 0; i < 1500; i += 1) writeSync(fd, Buffer.alloc(4096, (i % 250) + 1), 0, 4096, i * 2 * 4096);
		} finally {
			closeSync(fd);
		}
		// Room for the 1,500 ranges and the chunks they touch, though not beside a record for every chunk of the image.
		manifestWriteLimit.bytes = 160 * 1024;
		const saved = await t.a.save(wt, "fits");
		const manifest = await manifestOf(t.store, saved.snapshotId);
		assert.equal(manifest.version, 3);
		assert.ok(manifest.diff.rangeCount >= 1500, `${manifest.diff.rangeCount} ranges, none merged`);
		await assertGenerationsRebuild(t.store, [saved.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 240_000);

	test("a kept copy bound to another snapshot of the head's generation is never stacked on", async () => {
		const t = await setUp("atomic-stack-sid-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "sid");
		writeFileSync(join(wt, "a.txt"), "a\n");
		await t.a.save(wt, "sid");
		const stateDir = await t.a.stateDir(wt);
		const bindingPath = join(stateDir, CHECKPOINT_BINDING_FILENAME);
		const binding = JSON.parse(readFileSync(bindingPath, "utf8")) as { snapshotId: string };
		writeFileSync(bindingPath, JSON.stringify({ ...binding, snapshotId: "snap-another-machine" }));
		writeFileSync(join(wt, "b.txt"), "b\n");
		const saved = await t.a.save(wt, "sid");
		assert.equal((await manifestOf(t.store, saved.snapshotId)).version, 3, "a full diff against the base");
		await assertGenerationsRebuild(t.store, [saved.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 120_000);

	test("after another machine moves the head, this worktree never stacks on the copy it kept before", async () => {
		const t = await setUp("atomic-stack-other-xfs-");
		const b = machine(t.root, "b", t.storeDir);
		const wtA = t.mount("wt-a");
		const wtB = t.mount("wt-b");
		await t.init(wtA, "shared");
		writeFileSync(join(wtA, "a.txt"), "from a\n");
		await t.a.save(wtA, "shared");

		const woke = await restoreSnapshot({ cwd: wtB, chain: "shared", ...b.common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		writeFileSync(join(wtB, "b.txt"), "from b\n");
		const fromB = await b.save(wtB, "shared");

		writeFileSync(join(wtA, "a.txt"), "a again\n");
		const refused = await saveSnapshot({ cwd: wtA, chain: "shared", reason: "turn-end", ...t.a.common });
		assert.equal(refused.saved, false);
		if (refused.saved) throw new Error("unreachable");
		assert.equal(refused.error.code, "chain-conflict");

		const moved = await restoreSnapshot({ cwd: wtA, chain: "shared", force: true, ...t.a.common });
		assert.equal(moved.status, "restored", JSON.stringify(moved));
		writeFileSync(join(wtA, "c.txt"), "a after b\n");
		const saved = await t.a.save(wtA, "shared");
		const layers = manifestLayers(await manifestOf(t.store, saved.snapshotId));
		if (layers.length > 1) {
			assert.deepEqual(layers.at(-1)!.against, { generation: fromB.generation, snapshotId: fromB.snapshotId });
		}
		await assertGenerationsRebuild(
			t.store,
			[fromB.snapshotId, saved.snapshotId],
			t.prepared.localBasePath,
			join(t.root, "rebuilt"),
		);
	}, 180_000);

	test(`the stack starts over as one diff against the base past ${MAX_STACK_LAYERS_WRITTEN} layers`, async () => {
		const t = await setUp("atomic-stack-depth-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "depth");
		const ids: string[] = [];
		for (let i = 1; i <= MAX_STACK_LAYERS_WRITTEN + 2; i += 1) {
			writeFileSync(join(wt, `file-${i}.txt`), `generation ${i}\n`);
			ids.push((await t.a.save(wt, "depth")).snapshotId);
		}
		const depths = [];
		for (const id of ids) depths.push(manifestLayers(await manifestOf(t.store, id)).length);
		const expected = [...Array.from({ length: MAX_STACK_LAYERS_WRITTEN }, (_, i) => i + 1), 1, 2];
		assert.deepEqual(depths, expected);
		await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 300_000);

	test("the stack starts over when its layers would hold more than twice the bytes of one diff against the base", async () => {
		const t = await setUp("atomic-stack-bytes-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "bytes");
		writeFileSync(join(wt, "big.bin"), Buffer.alloc(8 * 1024 * 1024, 0x40));
		const ids = [(await t.a.save(wt, "bytes")).snapshotId];
		// Each rewrite of the same 8 MiB adds 8 MiB to the stack, while one diff against the base stays at 8 MiB.
		const depths: number[] = [];
		for (const fill of [0x41, 0x42]) {
			writeFileSync(join(wt, "big.bin"), Buffer.alloc(8 * 1024 * 1024, fill), { flag: "r+" });
			const saved = await t.a.save(wt, "bytes");
			ids.push(saved.snapshotId);
			depths.push(manifestLayers(await manifestOf(t.store, saved.snapshotId)).length);
		}
		assert.deepEqual(depths, [2, 1], "the second rewrite would make the stack hold three copies");
		await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 180_000);

	test("a save killed after its head was published, before it kept its copy, leaves the next save full and exact", async () => {
		const t = await setUp("atomic-stack-kill-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "kill");
		writeFileSync(join(wt, "a.txt"), "a\n");
		const first = await t.a.save(wt, "kill");
		const stateDir = await t.a.stateDir(wt);
		// What the state folder holds when a save is killed between the head swap and keeping its copy: the
		// binding and copy of the generation before.
		const kept = join(t.root, "kept-before");
		mkdirSync(kept);
		const cloneFiles = readdirSync(stateDir).filter((name) => /^checkpoint-.*\.img$/u.test(name));
		assert.equal(cloneFiles.length, 1, "one copy kept");
		for (const name of [CHECKPOINT_BINDING_FILENAME, ...cloneFiles]) {
			copyFileSync(join(stateDir, name), join(kept, name));
		}
		writeFileSync(join(wt, "b.txt"), "b\n");
		const second = await t.a.save(wt, "kill");
		for (const name of readdirSync(stateDir).filter((n) => n.startsWith("checkpoint"))) {
			rmSync(join(stateDir, name));
		}
		for (const name of readdirSync(kept)) copyFileSync(join(kept, name), join(stateDir, name));

		writeFileSync(join(wt, "c.txt"), "c\n");
		const third = await t.a.save(wt, "kill");
		assert.equal((await manifestOf(t.store, third.snapshotId)).version, 3, "no stack on the stale copy");
		writeFileSync(join(wt, "d.txt"), "d\n");
		const fourth = await t.a.save(wt, "kill");
		assert.equal(manifestLayers(await manifestOf(t.store, fourth.snapshotId)).length, 2, "stacking resumes");
		await assertGenerationsRebuild(
			t.store,
			[first.snapshotId, second.snapshotId, third.snapshotId, fourth.snapshotId],
			t.prepared.localBasePath,
			join(t.root, "rebuilt"),
		);
	}, 180_000);

	test("a save killed after its head swap, before its marker was written, recovers and saves in full", async () => {
		const t = await setUp("atomic-stack-marker-xfs-");
		const wt = t.mount("wt");
		await t.init(wt, "marker");
		writeFileSync(join(wt, "a.txt"), "a\n");
		await t.a.save(wt, "marker");
		const stateDir = await t.a.stateDir(wt);
		const markerBefore = await readChainMarker(stateDir);
		const binding = readFileSync(join(stateDir, CHECKPOINT_BINDING_FILENAME));
		const clone = readdirSync(stateDir).find((name) => /^checkpoint-.*\.img$/u.test(name))!;
		const cloneCopy = join(t.root, "clone-before.img");
		copyFileSync(join(stateDir, clone), cloneCopy);
		writeFileSync(join(wt, "b.txt"), "b\n");
		const second = await t.a.save(wt, "marker");
		// The head names generation 2; the worktree's marker and kept copy still name generation 1, with the save's
		// intent recorded as it is before the head swap.
		const markerAfter = await readChainMarker(stateDir);
		await writePendingSaveMarker(stateDir, markerAfter!);
		await writeChainMarker(stateDir, markerBefore!);
		for (const name of readdirSync(stateDir).filter((n) => /^checkpoint-.*\.img$/u.test(n))) {
			rmSync(join(stateDir, name));
		}
		copyFileSync(cloneCopy, join(stateDir, clone));
		writeFileSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), binding);

		writeFileSync(join(wt, "c.txt"), "c\n");
		const third = await t.a.save(wt, "marker");
		assert.equal(third.generation, second.generation + 1);
		assert.equal((await manifestOf(t.store, third.snapshotId)).version, 3);
		await assertGenerationsRebuild(t.store, [third.snapshotId], t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 180_000);

	test("on real XFS, head reports unverified after umount of a mounted save (edited or not) while release saves stay saved", async () => {
		const t = await setUp("atomic-head-umount-xfs-");
		const umount = (mountPoint: string) => {
			const res =
				typeof process.getuid === "function" && process.getuid() === 0
					? spawnSync(systemProgram("umount"), [mountPoint], { encoding: "utf8" })
					: spawnSync(systemProgram("sudo"), ["-n", systemProgram("umount"), mountPoint], { encoding: "utf8" });
			assert.equal(res.status, 0, res.stderr);
		};
		const cliHead = async (mountPoint: string, chain: string) => {
			const out: string[] = [];
			const err: string[] = [];
			const code = await runSnapshotsCommand(["head", "--chain", chain], {
				cwd: mountPoint,
				agentDir: t.a.common.agentDir,
				env: {
					...process.env,
					ATOMIC_SNAPSHOTS: "1",
					ATOMIC_SNAPSHOTS_STORAGE: t.a.common.snapshots.storage,
					ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: t.a.common.snapshots.baseCacheDir,
					ATOMIC_SNAPSHOTS_IMAGE_DIR: t.a.common.snapshots.imageDir,
				},
				stdout: (line) => out.push(line),
				stderr: (line) => err.push(line),
			});
			return { code, out, err };
		};

		// 1. Mounted save, then umount without editing: head reports honest can't-tell (unverified) and exits 1,
		// and from an outside folder with no default storage the printed restore + save commands both work verbatim.
		const wtA = t.mount("work tree's clean");
		const outside = join(t.root, "outside");
		mkdirSync(outside, { recursive: true });
		await t.init(wtA, "umount-clean");
		writeFileSync(join(wtA, "a.txt"), "a\n");
		await t.a.save(wtA, "umount-clean");
		umount(wtA);
		const cleanReport = await snapshotHead({ cwd: wtA, chain: "umount-clean", ...t.a.common });
		assert.equal(cleanReport.saved, false);
		assert.ok(!cleanReport.saved);
		assert.deepEqual(cleanReport.changedPaths, []);
		assert.equal(cleanReport.changedCount, 0);
		assert.equal(cleanReport.omitted[0]?.reason, "unverified");
		assert.match(cleanReport.omitted[0]?.message ?? "", /unmounted since the last save/u);
		assert.doesNotMatch(cleanReport.omitted[0]?.message ?? "", /nothing changed/iu);

		const bareEnv: NodeJS.ProcessEnv = {
			...process.env,
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: t.a.common.snapshots.baseCacheDir,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: t.a.common.snapshots.imageDir,
		};
		delete bareEnv.ATOMIC_SNAPSHOTS;
		delete bareEnv.ATOMIC_SNAPSHOTS_STORAGE;
		const outsideOut: string[] = [];
		const outsideErr: string[] = [];
		const outsideCode = await runSnapshotsCommand(
			[
				"head",
				"--worktree",
				wtA,
				"--snapshots",
				"--chain",
				"umount-clean",
				"--storage",
				t.a.common.snapshots.storage,
			],
			{
				cwd: outside,
				agentDir: t.a.common.agentDir,
				env: bareEnv,
				stdout: (line) => outsideOut.push(line),
				stderr: (line) => outsideErr.push(line),
			},
		);
		assert.equal(outsideCode, 1);
		assert.equal(outsideErr.length, 0);
		const line = outsideOut[0] ?? "";
		assert.match(
			line,
			/^head: unknown \(chain umount-clean, store head gen 1\): The worktree image was unmounted since the last save/u,
		);
		assert.ok(line.includes("atomic snapshots restore --snapshots --chain umount-clean --storage "), line);
		assert.ok(line.includes("atomic snapshots save --snapshots --chain umount-clean --storage "), line);
		assert.ok(line.includes("--into "), line);
		assert.ok(line.includes("--worktree "), line);
		// Running the suggested restore and save from the outside folder with bareEnv succeeds end-to-end.
		const restoreCode = await runSnapshotsCommand(
			[
				"restore",
				"--snapshots",
				"--chain",
				"umount-clean",
				"--storage",
				t.a.common.snapshots.storage,
				"--into",
				wtA,
			],
			{ cwd: outside, agentDir: t.a.common.agentDir, env: bareEnv, stdout: () => {}, stderr: () => {} },
		);
		assert.equal(restoreCode, 0);
		const saveCode = await runSnapshotsCommand(
			[
				"save",
				"--snapshots",
				"--chain",
				"umount-clean",
				"--storage",
				t.a.common.snapshots.storage,
				"--worktree",
				wtA,
			],
			{ cwd: outside, agentDir: t.a.common.agentDir, env: bareEnv, stdout: () => {}, stderr: () => {} },
		);
		assert.equal(saveCode, 0);
		const afterRecover = await snapshotHead({ cwd: wtA, chain: "umount-clean", ...t.a.common });
		assert.equal(afterRecover.saved, true);

		// 2. Mounted save, file edit: unsaved with changedPaths while mounted; still unverified (never saved) after umount.
		const wtB = t.mount("wt-umount-edited");
		await t.init(wtB, "umount-edited");
		writeFileSync(join(wtB, "b.txt"), "b\n");
		await t.a.save(wtB, "umount-edited");
		const markerB = (await readChainMarker(await t.a.stateDir(wtB)))!;
		writeFileSync(join(wtB, "edited.txt"), "dirty\n");
		const mountedDirty = await snapshotHead({ cwd: wtB, chain: "umount-edited", ...t.a.common });
		assert.equal(mountedDirty.saved, false);
		assert.ok(!mountedDirty.saved);
		assert.deepEqual(mountedDirty.omitted, []);
		assert.deepEqual(mountedDirty.changedPaths, [markerB.imagePath]);
		umount(wtB);
		const unmountedDirty = await snapshotHead({ cwd: wtB, chain: "umount-edited", ...t.a.common });
		assert.equal(unmountedDirty.saved, false);
		assert.ok(!unmountedDirty.saved);
		assert.equal(unmountedDirty.omitted[0]?.reason, "unverified");
		assert.deepEqual(unmountedDirty.changedPaths, []);

		// 3. Release save: head reports saved: true (exit 0); tampering with the detached image reports unsaved.
		const wtC = t.mount("wt-release");
		await t.init(wtC, "release-clean");
		writeFileSync(join(wtC, "c.txt"), "c\n");
		await t.a.save(wtC, "release-clean", "release");
		const releaseClean = await snapshotHead({ cwd: wtC, chain: "release-clean", ...t.a.common });
		assert.equal(releaseClean.saved, true);
		const releaseCli = await cliHead(wtC, "release-clean");
		assert.equal(releaseCli.code, 0);
		const markerC = (await readChainMarker(await t.a.stateDir(wtC)))!;
		const later = new Date(Date.now() + 10_000);
		utimesSync(markerC.imagePath, later, later);
		const releaseDirty = await snapshotHead({ cwd: wtC, chain: "release-clean", ...t.a.common });
		assert.equal(releaseDirty.saved, false);
		assert.ok(!releaseDirty.saved);
		assert.deepEqual(releaseDirty.omitted, []);
		assert.deepEqual(releaseDirty.changedPaths, [markerC.imagePath]);
	}, 240_000);

	test("snapshotHead never trusts an unsynced image stamp on a mounted Linux worktree when no checkpoint clone is bound", async () => {
		const t = await setUp("atomic-head-unflushed-xfs-");
		const wt = t.mount("wt-head-unflushed");
		await t.init(wt, "head-unflushed");

		// 1. Right after init (gen 0), no checkpoint clone is bound yet and init recorded a real file listing:
		//    clean mounted worktree reports saved: true from its recorded listing, and an unflushed page-cache
		//    write reports saved: false immediately (never trusting stale imageStamp).
		const initClean = await snapshotHead({ cwd: wt, chain: "head-unflushed", ...t.a.common });
		assert.equal(initClean.saved, true, JSON.stringify(initClean));

		writeFileSync(join(wt, "unflushed-init.txt"), "dirty-in-page-cache\n");
		const initDirty = await snapshotHead({ cwd: wt, chain: "head-unflushed", ...t.a.common });
		assert.equal(initDirty.saved, false, "unflushed mounted write must report saved: false without checkpoint.json");
		rmSync(join(wt, "unflushed-init.txt"), { force: true });

		// 2. Save gen 1 on reflink XFS (skips worktreeListingDigest) and drop checkpoint.json: with neither a
		//    verified checkpoint clone nor a recorded listing, mounted snapshotHead must report unverified rather
		//    than trusting imageStamp alone (both clean and with an unflushed write).
		writeFileSync(join(wt, "saved.txt"), "gen-1\n");
		await t.a.save(wt, "head-unflushed");
		const stateDir = await t.a.stateDir(wt);
		rmSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), { force: true });

		const noBaselineClean = await snapshotHead({ cwd: wt, chain: "head-unflushed", ...t.a.common });
		assert.equal(
			noBaselineClean.saved,
			false,
			"mounted worktree without checkpoint or listing must not trust imageStamp",
		);
		assert.equal(noBaselineClean.omitted?.[0]?.reason, "unverified", JSON.stringify(noBaselineClean));
		assert.deepEqual(noBaselineClean.changedPaths, []);

		writeFileSync(join(wt, "unflushed.txt"), "dirty-in-page-cache\n");
		const noBaselineDirty = await snapshotHead({ cwd: wt, chain: "head-unflushed", ...t.a.common });
		assert.equal(noBaselineDirty.saved, false);
		assert.equal(noBaselineDirty.omitted?.[0]?.reason, "unverified", JSON.stringify(noBaselineDirty));
		assert.deepEqual(noBaselineDirty.changedPaths, []);
		rmSync(join(wt, "unflushed.txt"), { force: true });

		// 3. On a non-reflink image folder (where a mounted save still records a real worktreeListingDigest and
		//    binds no checkpoint clone), clean mounted head reports saved: true from the listing, an unflushed
		//    page-cache write reports saved: false immediately, and dropping the listing reports unverified.
		const mountsUnderDir = (prefix: string): string[] | undefined => {
			try {
				const canon = realpathSync(prefix);
				const found: string[] = [];
				for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
					if (!line) continue;
					const sep = line.indexOf(" - ");
					if (sep < 0) return undefined;
					const field = line.slice(0, sep).split(" ")[4];
					if (field === undefined) return undefined;
					const mp = field.replace(/\\([0-7]{3})/gu, (_, oct: string) =>
						String.fromCharCode(Number.parseInt(oct, 8)),
					);
					if (mp === canon || mp.startsWith(`${canon}/`)) found.push(mp);
				}
				return found;
			} catch {
				return undefined;
			}
		};
		const nonReflinkParent = [tmpdir(), "/dev/shm"].find((dir) => {
			if (!existsSync(dir)) return false;
			let probeDir: string | undefined;
			try {
				probeDir = mkdtempSync(join(dir, "atomic-nr-probe-"));
				const src = join(probeDir, "src");
				const dst = join(probeDir, "dst");
				writeFileSync(src, "p");
				copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE_FORCE);
				return false;
			} catch {
				return probeDir !== undefined;
			} finally {
				if (probeDir !== undefined) rmSync(probeDir, { recursive: true, force: true });
			}
		});
		if (nonReflinkParent !== undefined) {
			const nrDir = realpathSync(mkdtempSync(join(nonReflinkParent, "atomic head unflushed nr ")));
			const nrWt = join(nrDir, "wt");
			mkdirSync(nrWt);
			try {
				const nrSnapshots = {
					...t.a.common.snapshots,
					imageDir: join(nrDir, "images"),
				};
				const nrCommon = { ...t.a.common, snapshots: nrSnapshots, chain: "head-unflushed-nr" };
				await initSnapshotWorktree({ cwd: nrWt, baseId: t.prepared.base.baseId, ...nrCommon });
				assert.deepEqual(
					mountsUnderDir(nrDir),
					[nrWt],
					"decoded /proc/self/mountinfo matches a mount path containing spaces",
				);
				writeFileSync(join(nrWt, "nr-saved.txt"), "gen-1\n");
				const nrSaved = await saveSnapshot({ cwd: nrWt, reason: "release", keepMounted: true, ...nrCommon });
				assert.ok(nrSaved.saved, nrSaved.saved ? "" : nrSaved.error.message);

				const { stateDir: nrStateDir } = await resolveWorktreeStateDir(nrSnapshots.imageDir, nrWt);
				const nrMarker = (await readChainMarker(nrStateDir))!;
				assert.ok(nrMarker.worktreeListingDigest !== undefined, "non-reflink save records a real file listing");
				rmSync(join(nrStateDir, CHECKPOINT_BINDING_FILENAME), { force: true });

				const nrClean = await snapshotHead({ cwd: nrWt, ...nrCommon });
				assert.equal(nrClean.saved, true, JSON.stringify(nrClean));

				writeFileSync(join(nrWt, "nr-unflushed.txt"), "dirty-in-page-cache\n");
				const nrDirty = await snapshotHead({ cwd: nrWt, ...nrCommon });
				assert.equal(nrDirty.saved, false, "unflushed mounted write must report saved: false on non-reflink");

				rmSync(join(nrWt, "nr-unflushed.txt"), { force: true });
				const { worktreeListingDigest: _d, worktreeListingFixedAt: _f, ...nrWithoutListing } = nrMarker;
				await writeChainMarker(nrStateDir, nrWithoutListing);
				const nrNoBaseline = await snapshotHead({ cwd: nrWt, ...nrCommon });
				assert.equal(nrNoBaseline.saved, false);
				assert.equal(nrNoBaseline.omitted?.[0]?.reason, "unverified", JSON.stringify(nrNoBaseline));
				assert.deepEqual(nrNoBaseline.changedPaths, []);
			} finally {
				const remaining = mountsUnderDir(nrDir);
				let allUnmounted = remaining !== undefined;
				if (remaining !== undefined) {
					for (const mp of [...remaining].sort((a, b) => b.length - a.length)) {
						const res = spawnSync(systemProgram("sudo"), ["-n", systemProgram("umount"), mp], {
							stdio: "ignore",
						});
						if (res.status !== 0) allUnmounted = false;
					}
				}
				const afterUnmount = mountsUnderDir(nrDir);
				if (allUnmounted && afterUnmount !== undefined && afterUnmount.length === 0) {
					rmSync(nrDir, { recursive: true, force: true });
				}
			}
		}
	}, 180_000);
});
