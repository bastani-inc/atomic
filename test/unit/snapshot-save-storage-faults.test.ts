import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	isSnapshotStoreError,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { admitLocalBaseImage } from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import {
	formatHeadAdvancedMessage,
	initSnapshotWorktree,
	isSnapshotError,
	loadImageManifestV3,
	resolveWorktreeStateDir,
	saveSnapshot,
	saveSnapshotInternal,
	snapshotHead,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { pendingSaveMarkerPath } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { quoteShellWord } from "../../packages/coding-agent/src/utils/shell-word.ts";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	type MockMountOptions,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

/**
 * What the file system does differently in a test: a step taken just before a path is read, or an image folder that
 * is a file system kept in a file on another disk (as `/proc/self/mountinfo` and sysfs show it), with that disk's free
 * space.
 */
const faults = vi.hoisted(() => ({
	beforeStat: undefined as ((path: string) => void) | undefined,
	beforeLstat: undefined as ((path: string) => void) | undefined,
	beforeOpen: undefined as ((path: string) => void) | undefined,
	mountInfo: undefined as string | undefined,
	failWriteOf: undefined as ((path: string) => Error | undefined) | undefined,
	backing: new Map<string, string>(),
	freeBytes: new Map<string, number>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		statfs: (async (path: unknown, ...rest: unknown[]) => {
			const free = typeof path === "string" ? faults.freeBytes.get(path) : undefined;
			if (free !== undefined) {
				return {
					type: 0,
					bsize: 4096,
					blocks: 1 << 30,
					bfree: free / 4096,
					bavail: free / 4096,
					files: 0,
					ffree: 0,
				};
			}
			return (actual.statfs as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.statfs,
		// The local store checks an object with `lstat` before it opens it.
		lstat: (async (path: Parameters<typeof actual.lstat>[0], ...rest: unknown[]) => {
			faults.beforeLstat?.(String(path));
			return (actual.lstat as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.lstat,
		stat: (async (path: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
			faults.beforeStat?.(String(path));
			return (actual.stat as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.stat,
		open: (async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
			faults.beforeOpen?.(String(path));
			const handle = await (actual.open as (...args: unknown[]) => Promise<Awaited<ReturnType<typeof actual.open>>>)(
				path,
				...rest,
			);
			const failure = faults.failWriteOf?.(String(path));
			if (failure === undefined) return handle;
			return new Proxy(handle, {
				get(target, property, receiver) {
					if (property === "writeFile") return async () => Promise.reject(failure);
					const value = Reflect.get(target, property, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		}) as typeof actual.open,
		readFile: (async (path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
			if (path === "/proc/self/mountinfo" && faults.mountInfo !== undefined) return faults.mountInfo;
			const backing = typeof path === "string" ? faults.backing.get(path) : undefined;
			if (backing !== undefined) return `${backing}\n`;
			return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof actual.readFile,
	};
});

const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	faults.beforeStat = undefined;
	faults.beforeLstat = undefined;
	faults.beforeOpen = undefined;
	faults.mountInfo = undefined;
	faults.failWriteOf = undefined;
	faults.backing.clear();
	faults.freeBytes.clear();
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

const CHAIN = "faults-chain";

async function savedChain(mockOptions: MockMountOptions = {}) {
	const sandbox = createSnapshotSandbox("atomic-save-faults-");
	const mock = createMockMount(mockOptions);
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, mock, snapshots, common, prepared, mountA, imageA: init.imagePath, gen1 };
}

function manifestFile(sandbox: SnapshotSandbox, snapshotId: string): string {
	return join(realpathSync(sandbox.storeDir), "manifests", `${snapshotId}.json`);
}

function headFile(sandbox: SnapshotSandbox): string {
	return join(realpathSync(sandbox.storeDir), "heads", `${CHAIN}.json`);
}

async function openStore(sandbox: SnapshotSandbox): Promise<SnapshotObjectStore> {
	const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
	stores.push(store);
	return store;
}

/** Runs `step` once, the first time `path` is about to be read. */
function onceBefore(path: string, step: () => void): (seen: string) => void {
	let done = false;
	return (seen) => {
		if (done || seen !== path) return;
		done = true;
		step();
	};
}

/** The advice for a chain whose head can't be used, to save the files of `worktree`, which still has them. */
const headAdvice = (worktree: string): string =>
	"This is the chain's head, and its earlier generations are listed only in it, so none of them can be restored through " +
	`this chain. Save this worktree's files as a new chain with \`atomic snapshots save --new-chain --worktree ${quoteShellWord(worktree)}\` ` +
	`(or \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(worktree)}\`), or start over with \`--chain <new id>\`.`;

describe("a save whose head manifest is gone from storage", () => {
	test("reports the head missing when the head is gone too", async () => {
		const env = await savedChain();
		const manifest = manifestFile(env.sandbox, env.gen1.snapshotId);
		rmSync(manifest);
		faults.beforeLstat = onceBefore(manifest, () => rmSync(headFile(env.sandbox)));
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "chain-conflict");
		assert.equal(refused.error.conflict, "head-missing");
		assert.equal(refused.error.expectedGeneration, 1);
		assert.equal(refused.error.message, `Chain "${CHAIN}" head disappeared while loading generation 1.`);
		assert.equal(refused.error.retryable, false);
	});

	for (const [field, value] of [
		["generation", 2],
		["snapshotId", "snap-moved-on"],
		["manifestSha256", "f".repeat(64)],
	] as const) {
		test(`reports the head advanced when another head with another ${field} took its place`, async () => {
			const env = await savedChain();
			const manifest = manifestFile(env.sandbox, env.gen1.snapshotId);
			rmSync(manifest);
			const head = JSON.parse(readFileSync(headFile(env.sandbox), "utf8")) as Record<string, unknown>;
			const moved = { ...head, [field]: value };
			faults.beforeLstat = onceBefore(manifest, () => writeFileSync(headFile(env.sandbox), JSON.stringify(moved)));
			writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
			const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.ok(!refused.saved && isSnapshotError(refused.error));
			assert.equal(refused.error.code, "chain-conflict");
			assert.equal(refused.error.conflict, "head-advanced");
			assert.equal(refused.error.headGeneration, moved.generation);
			assert.equal(refused.error.expectedGeneration, 1);
			assert.equal(
				refused.error.message,
				formatHeadAdvancedMessage({
					chain: CHAIN,
					worktree: env.mountA,
					headGeneration: moved.generation as number,
					expectedGeneration: 1,
					headUpdatedAt: moved.updatedAt as string,
				}),
			);
			assert.equal(refused.error.retryable, false);
		});
	}

	test("reports a manifest that doesn't match its checksum as it is, though the head moved meanwhile", async () => {
		const env = await savedChain();
		const manifest = manifestFile(env.sandbox, env.gen1.snapshotId);
		writeFileSync(manifest, `${readFileSync(manifest, "utf8")} `);
		const head = JSON.parse(readFileSync(headFile(env.sandbox), "utf8")) as Record<string, unknown>;
		faults.beforeOpen = onceBefore(manifest, () =>
			writeFileSync(headFile(env.sandbox), JSON.stringify({ ...head, generation: 2 })),
		);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "corrupt");
		assert.match(refused.error.message, /its stored manifest does not match the checksum recorded for it/u);
	});

	test("reports the manifest missing when the head stays as it was", async () => {
		const env = await savedChain();
		rmSync(manifestFile(env.sandbox, env.gen1.snapshotId));
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "corrupt");
		assert.equal(
			refused.error.message,
			`Generation 1 of chain "${CHAIN}" (snapshot "${env.gen1.snapshotId}") cannot be used: its manifest is missing ` +
				`from storage. ${headAdvice(env.mountA)}`,
		);
	});

	test("reports the head report's error with the same words", async () => {
		const env = await savedChain();
		rmSync(manifestFile(env.sandbox, env.gen1.snapshotId));
		const report = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!report.saved && isSnapshotError(report.error));
		assert.equal(
			report.error.message,
			`Generation 1 of chain "${CHAIN}" (snapshot "${env.gen1.snapshotId}") cannot be used: its manifest is missing ` +
				`from storage. ${headAdvice(env.mountA)}`,
		);
	});
});

describe("loading a manifest", () => {
	async function stored() {
		const env = await savedChain();
		return { ...env, store: await openStore(env.sandbox), manifest: manifestFile(env.sandbox, env.gen1.snapshotId) };
	}
	const failure = async (promise: Promise<unknown>) => {
		const error = await promise.then(
			() => assert.fail("the manifest loaded"),
			(caught: unknown) => caught,
		);
		assert.ok(isSnapshotError(error), String(error));
		return error;
	};

	test("names the snapshot and its chain, or the snapshot alone, when no generation is known", async () => {
		const env = await stored();
		rmSync(env.manifest);
		const id = env.gen1.snapshotId;
		const onChain = await failure(loadImageManifestV3(env.store, id, undefined, undefined, { chain: CHAIN }));
		assert.equal(
			onChain.message,
			`Snapshot "${id}" on chain "${CHAIN}" cannot be used: its manifest is missing from storage. Run ` +
				`\`atomic snapshots list --chain ${CHAIN}\` to see its other generations, then restore a good one with ` +
				`\`atomic snapshots rollback --chain ${CHAIN} --generation N\`, or continue from it on a new chain with ` +
				`\`atomic snapshots fork --from-chain ${CHAIN} --generation N\`.`,
		);
		assert.equal(Object.hasOwn(onChain, "cause"), false);
		const generationOnly = await failure(loadImageManifestV3(env.store, id, undefined, undefined, { generation: 1 }));
		assert.match(
			generationOnly.message,
			new RegExp(`^Snapshot "${id}" cannot be used: its manifest is missing from storage\\. `, "u"),
		);
		const alone = await failure(loadImageManifestV3(env.store, id));
		assert.equal(
			alone.message,
			`Snapshot "${id}" cannot be used: its manifest is missing from storage. Run ` +
				"`atomic snapshots list --chain <chain>` to see its other generations, then restore a good one with " +
				"`atomic snapshots rollback --chain <chain> --generation N`, or continue from it on a new chain with " +
				"`atomic snapshots fork --from-chain <chain> --generation N`.",
		);
	});

	test("refuses a manifest larger than a manifest can be before reading it", async () => {
		const env = await stored();
		truncateSync(env.manifest, 16 * 1024 * 1024 + 1);
		const error = await failure(loadImageManifestV3(env.store, env.gen1.snapshotId));
		assert.match(
			error.message,
			/^Snapshot "[^"]+" cannot be used: its manifest is 16777217 bytes, over the 16777216-byte limit for a manifest\. /u,
		);
	});

	test("says a stored manifest doesn't match its checksum, and keeps what storage reported", async () => {
		const env = await stored();
		const text = readFileSync(env.manifest, "utf8");
		writeFileSync(env.manifest, `${text} `);
		const head = JSON.parse(readFileSync(headFile(env.sandbox), "utf8")) as { manifestSha256: string };
		const error = await failure(loadImageManifestV3(env.store, env.gen1.snapshotId, head.manifestSha256));
		assert.match(
			error.message,
			/^Snapshot "[^"]+" cannot be used: its stored manifest does not match the checksum recorded for it\. /u,
		);
		assert.ok(isSnapshotStoreError(error.cause), String(error.cause));
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"passes on a manifest storage won't let it read",
		async () => {
			const env = await stored();
			chmodSync(env.manifest, 0o000);
			const error = await failure(loadImageManifestV3(env.store, env.gen1.snapshotId));
			assert.notEqual(error.code, "corrupt");
		},
	);

	test("says the manifest is missing when it is removed after its size was checked", async () => {
		const env = await stored();
		faults.beforeOpen = onceBefore(env.manifest, () => rmSync(env.manifest));
		const error = await failure(loadImageManifestV3(env.store, env.gen1.snapshotId));
		assert.match(error.message, /^Snapshot "[^"]+" cannot be used: its manifest is missing from storage\. /u);
	});
});

describe.runIf(process.platform === "linux")("a save whose image folder is kept in a file on a full disk", () => {
	/** Makes `imageDir` a file system kept in a file on a disk with no free space. */
	function onFullDisk(sandbox: SnapshotSandbox): void {
		const folder = realpathSync(sandbox.imageDir);
		const disk = join(realpathSync(sandbox.root), "outer");
		mkdirSync(disk);
		faults.mountInfo = [
			"22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
			`98 22 7:7 / ${folder} rw,noatime - xfs /dev/loop7 rw,attr2`,
		].join("\n");
		faults.backing.set("/sys/block/loop7/loop/backing_file", join(disk, "images.xfs"));
		faults.freeBytes.set(disk, 0);
	}

	test("refuses while the worktree is mounted", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		onFullDisk(env.sandbox);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "no-space");
	});

	test("refuses when the controller can't say whether the worktree is mounted", async () => {
		const env = await savedChain({ withoutIsMounted: true });
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		onFullDisk(env.sandbox);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!refused.saved && isSnapshotError(refused.error));
		assert.equal(refused.error.code, "no-space");
	});

	test("goes on for a worktree that isn't mounted, since it has nothing to detach", async () => {
		const env = await savedChain();
		await env.mock.controller.unmount({ imagePath: env.imageA, mountPoint: env.mountA, format: "xfs-raw" });
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		onFullDisk(env.sandbox);
		const report = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(report.saved || report.error.code !== "no-space", report.saved ? "" : report.error.message);
	});
});

describe("a save whose head swap may have landed though it failed", () => {
	test("keeps its save-in-progress record, which the next head check adopts", async () => {
		const env = await savedChain();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		const head = headFile(env.sandbox);
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			...env.common,
			// The head swap reads the head's version once before it writes and once after: the second read fails.
			onBeforeManifestPut: () => {
				let reads = 0;
				faults.beforeStat = (path) => {
					if (path !== head) return;
					reads += 1;
					if (reads === 2) throw Object.assign(new Error("I/O error"), { code: "EIO", path });
				};
			},
		});
		faults.beforeStat = undefined;
		assert.ok(!saved.saved && isSnapshotError(saved.error));
		assert.notEqual(saved.error.code, "chain-conflict");
		assert.equal(existsSync(pendingSaveMarkerPath(stateDir)), true);
		const report = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(report.saved, true);
		assert.ok(report.saved && report.generation === 2);
	});
});

describe("a save whose head swap storage refused", () => {
	for (const code of ["access-denied", "credentials-missing", "credentials-invalid", "credentials-expired"] as const) {
		test(`drops its save-in-progress record when storage answers ${code}, since the head is as it was`, async () => {
			const env = await savedChain();
			const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
			writeImageBlock(env.imageA, BLOCK * 6, 0xbc);
			const refusal = new SnapshotStoreError({
				code,
				storageUrl: env.sandbox.storeUrl,
				summary: "Storage refused the request",
				hint: "Check the storage credentials.",
				retryable: false,
				operation: "compareAndSwapHead",
			});
			const swap = vi.spyOn(LocalSnapshotObjectStore.prototype, "compareAndSwapHead").mockRejectedValue(refusal);
			try {
				const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
				assert.ok(!saved.saved && isSnapshotError(saved.error));
				assert.equal(saved.error.code, code);
				assert.equal(swap.mock.calls.length > 0, true, "the save got as far as the head swap");
			} finally {
				swap.mockRestore();
			}
			assert.equal(existsSync(pendingSaveMarkerPath(stateDir)), false);
		});
	}
});

describe("a base cache stamp that can't be written", () => {
	test("fails the admission and leaves no half-written stamp", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-faults-");
		mkdirSync(sandbox.imageDir, { recursive: true });
		const bytes = Buffer.from("a cached base image's bytes");
		const imagePath = join(sandbox.imageDir, "image.img");
		writeFileSync(imagePath, bytes);
		const image = { rawSha256: createHash("sha256").update(bytes).digest("hex"), imageBytes: bytes.byteLength };
		const cacheDir = join(sandbox.baseCacheDir, "0123456789abcdef");
		const diskFull = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		faults.failWriteOf = (path) => (basename(path).startsWith(".atomic-stamp-") ? diskFull : undefined);
		await assert.rejects(admitLocalBaseImage(imagePath, cacheDir, "xfs-raw", image), (error) => error === diskFull);
		assert.deepEqual(
			readdirSync(cacheDir).filter((name) => name.startsWith(".atomic-stamp-") || name.endsWith(".stamp.json")),
			[],
		);
	});
});
