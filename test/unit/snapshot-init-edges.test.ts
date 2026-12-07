import assert from "node:assert/strict";
import {
	copyFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { quoteShellWord } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	baseMetadataObjectKey,
	computeBaseId,
	ensureSnapshotBase,
	initSnapshotWorktree,
	isSnapshotError,
	prepareSnapshotBase,
	readChainMarker,
	resolveWorktreeStateDir,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
	snapshotHead,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	mountFolderOlderThanRestore,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	vi.unstubAllEnvs();
	removeSnapshotSandboxes();
});

const CHAIN = "init-chain";

async function prepared(controller: SnapshotMountController = createMockMount().controller) {
	const sandbox = createSnapshotSandbox("atomic-init-edges-");
	const snapshots = snapshotSettings(sandbox, controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const base = (await prepareTestBase(sandbox, controller)).base;
	return { sandbox, snapshots, common, base };
}

type Env = Awaited<ReturnType<typeof prepared>>;

async function refusal(promise: Promise<unknown>) {
	const error = await promise.then(
		() => assert.fail("it went through"),
		(caught: unknown) => caught,
	);
	assert.ok(isSnapshotError(error), String(error));
	return error;
}

function openInFolder(folder: string): number {
	const real = realpathSync(folder);
	return readdirSync("/proc/self/fd").filter((fd) => {
		try {
			return readlinkSync(join("/proc/self/fd", fd)) === real;
		} catch {
			return false;
		}
	}).length;
}

/** Writes a copy of the stored record of `base` with `changes`, under the base ID its format and SHA-256 make. */
function storeEditedRecord(env: Env, changes: Record<string, unknown>): string {
	const record = { ...env.base, ...changes } as typeof env.base;
	const baseId = computeBaseId(record.imageFormat, record.rawSha256);
	writeFileSync(join(env.sandbox.storeDir, baseMetadataObjectKey(baseId)), JSON.stringify({ ...record, baseId }));
	return baseId;
}

describe("setting up a worktree", () => {
	test("refuses a second init of the same worktree while the first runs, naming it", async () => {
		const mock = createMockMount();
		let armed = false;
		let entered!: () => void;
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let letGo!: () => void;
		const held = new Promise<void>((resolve) => {
			letGo = resolve;
		});
		// The first init stops right after it took the worktree's lock, where it asks whether the folder is mounted.
		const gated: SnapshotMountController = {
			...mock.controller,
			async isMounted(mountPoint, expectedImagePath) {
				if (armed) {
					armed = false;
					entered();
					await held;
				}
				return (await mock.controller.isMounted?.(mountPoint, expectedImagePath)) ?? false;
			},
		};
		const env = await prepared(gated);
		const mountA = env.sandbox.mount("a");
		armed = true;
		const first = initSnapshotWorktree({ cwd: mountA, baseId: env.base.baseId, chain: CHAIN, ...env.common });
		await inside;
		const error = await refusal(
			initSnapshotWorktree({ cwd: mountA, baseId: env.base.baseId, chain: CHAIN, ...env.common }),
		);
		letGo();
		await first;
		assert.equal(error.code, "busy");
		assert.equal(
			error.message,
			`Another init of the worktree at ${mountA} is running (atomic, pid ${process.pid}). Wait for it to finish, then run the command again.`,
		);
	});
	for (const name of ["headMustBe", "expectGeneration"] as const) {
		test(`refuses ${name} other than 0`, async () => {
			const env = await prepared();
			const error = await refusal(
				initSnapshotWorktree({
					cwd: env.sandbox.mount("a"),
					baseId: env.base.baseId,
					chain: CHAIN,
					[name]: 2,
					...env.common,
				}),
			);
			assert.equal(error.code, "invalid-setting");
			assert.equal(
				error.message,
				`${name} on init must be 0: a new worktree starts at generation 0, before its chain has a head.`,
			);
			assert.equal(error.retryable, false);
		});
	}

	test("needs a storage location", async () => {
		const env = await prepared();
		const { storage: _storage, ...withoutStorage } = env.snapshots;
		const error = await refusal(
			initSnapshotWorktree({
				cwd: env.sandbox.mount("a"),
				baseId: env.base.baseId,
				chain: CHAIN,
				...env.common,
				snapshots: withoutStorage,
			}),
		);
		assert.equal(error.code, "no-storage");
	});

	test("that expects no head needs the chain's storage, though bases are kept elsewhere", async () => {
		const env = await prepared();
		const { storage: _storage, ...withoutStorage } = env.snapshots;
		const error = await refusal(
			initSnapshotWorktree({
				cwd: env.sandbox.mount("a"),
				baseId: env.base.baseId,
				chain: CHAIN,
				headMustBe: 0,
				...env.common,
				snapshots: { ...withoutStorage, baseStorage: env.sandbox.storeUrl },
			}),
		);
		assert.equal(error.code, "no-storage");
	});

	test("that expects no head refuses a chain with a head, naming when it moved", async () => {
		const env = await prepared();
		const mountA = env.sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: env.base.baseId, chain: CHAIN, ...env.common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
		const saved = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...env.common });
		if (!saved.saved) throw saved.error;
		const head = JSON.parse(readFileSync(join(env.sandbox.storeDir, "heads", `${CHAIN}.json`), "utf8")) as {
			updatedAt: string;
		};
		// Only Linux lists a process's open files in /proc/self/fd.
		const before = process.platform === "linux" ? openInFolder(env.sandbox.storeDir) : 0;
		const error = await refusal(
			initSnapshotWorktree({
				cwd: env.sandbox.mount("b"),
				baseId: env.base.baseId,
				chain: CHAIN,
				headMustBe: 0,
				...env.common,
			}),
		);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.headUpdatedAt, head.updatedAt);
		assert.equal(
			error.message,
			`Chain "${CHAIN}" head is at generation 1, but this init expected no head (--head-must-be 0); nothing was ` +
				`mounted or changed. Run \`atomic snapshots list --chain ${CHAIN}\` to see the chain.`,
		);
		if (process.platform === "linux") assert.equal(openInFolder(env.sandbox.storeDir), before);
	});

	test("refuses a base other than the one the host expects, naming its record", async () => {
		const env = await prepared();
		const other = `base-${"0".repeat(32)}`;
		const error = await refusal(
			initSnapshotWorktree({
				cwd: env.sandbox.mount("a"),
				baseId: env.base.baseId,
				chain: CHAIN,
				expectBase: { baseId: other, rawSha256: env.base.rawSha256 },
				...env.common,
			}),
		);
		assert.equal(
			error.message,
			`bases/${env.base.baseId}.json names base "${env.base.baseId}", not "${other}", so Atomic won't use it. ` +
				"Check which base the host recorded for this document.",
		);
	});

	for (const [label, changes, platformWords] of [
		["another operating system", { os: "plan9" }, "plan9 (xfs-raw)"],
		["another image format", { imageFormat: "vhdx-ntfs" }, `${process.platform} (vhdx-ntfs)`],
	] as const) {
		test.skipIf(process.platform !== "linux")(`refuses a base for ${label}`, async () => {
			const env = await prepared();
			const baseId = storeEditedRecord(env, changes);
			const init = await refusal(
				initSnapshotWorktree({ cwd: env.sandbox.mount("a"), baseId, chain: CHAIN, ...env.common }),
			);
			assert.equal(init.code, "os-mismatch");
			assert.equal(
				init.message,
				`Prepared base "${baseId}" is for ${platformWords} and cannot be initialized on linux (xfs-raw).`,
			);
			assert.equal(init.retryable, false);
			const ensure = await refusal(ensureSnapshotBase({ baseId, ...env.common }));
			assert.equal(ensure.code, "os-mismatch");
			assert.equal(
				ensure.message,
				`Prepared base "${baseId}" is for ${platformWords} and cannot be used on linux (xfs-raw).`,
			);
			assert.equal(ensure.retryable, false);
		});
	}

	test("refuses a folder that holds files when the controller can't say whether it is mounted", async () => {
		const env = await prepared(createMockMount({ withoutIsMounted: true }).controller);
		const mountA = env.sandbox.mount("a");
		mkdirSync(mountA, { recursive: true });
		writeFileSync(join(mountA, "left-behind.txt"), "x");
		const error = await refusal(
			initSnapshotWorktree({ cwd: mountA, baseId: env.base.baseId, chain: CHAIN, ...env.common }),
		);
		assert.equal(error.retryable, false);
		assert.deepEqual(readdirSync(mountA), ["left-behind.txt"]);
	});

	test("leaves an image already at the image path, and says how to keep or replace it", async () => {
		const env = await prepared();
		const mountA = env.sandbox.mount("a");
		const first = await initSnapshotWorktree({ cwd: mountA, baseId: env.base.baseId, chain: CHAIN, ...env.common });
		await createMockMount().controller.unmount({ imagePath: first.imagePath, mountPoint: mountA, format: "xfs-raw" });
		const error = await refusal(
			initSnapshotWorktree({
				cwd: mountA,
				baseId: env.base.baseId,
				chain: CHAIN,
				imagePath: first.imagePath,
				...env.common,
				snapshots: {
					...env.snapshots,
					mountController: { ...createMockMount().controller, isMounted: async () => true },
				},
			}),
		);
		assert.equal(error.code, "chain-conflict");
		assert.equal(
			error.message,
			`"${first.imagePath}" already holds a worktree image, so init left it as it is. To keep it, mount it with ` +
				`\`atomic snapshots restore --into ${quoteShellWord(mountA)}\`; to replace it with a fresh copy of base ` +
				`${env.base.baseId}, losing what it holds that no snapshot saved, call initSnapshotWorktree again with \`force: true\`.`,
		);
		assert.equal(error.retryable, false);
	});

	test("attaches a worktree the host expects at generation 0 when no generation is named", async () => {
		const mock = createMockMount();
		const mounted: SnapshotMountContext[] = [];
		const recording: SnapshotMountController = {
			...mock.controller,
			mount: async (context) => {
				mounted.push(context);
				await mock.controller.mount(context);
			},
		};
		const env = await prepared(recording);
		const record = { v: 1, keyId: "0123456789abcdef", payload: "eyJnIjowfQ", signature: "c2ln" };
		await initSnapshotWorktree({
			cwd: env.sandbox.mount("a"),
			baseId: env.base.baseId,
			chain: CHAIN,
			expect: record,
			...env.common,
		});
		assert.equal(mounted.at(-1)?.generation, 0);
		assert.deepEqual(mounted.at(-1)?.expect, record);
	});

	test("in a folder that was there before, records its files, so the worktree reads as saved until they change", async () => {
		const env = await prepared();
		const mountA = env.sandbox.mount("a");
		await mountFolderOlderThanRestore(mountA);
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: env.base.baseId, chain: CHAIN, ...env.common });
		const later = new Date(Date.now() + 5_000);
		utimesSync(init.imagePath, later, later);
		assert.equal((await snapshotHead({ cwd: mountA, chain: CHAIN, ...env.common })).saved, true);
	});
});

describe("a worktree image path given to init", () => {
	test("is refused outside snapshots.imageDir", async () => {
		const env = await prepared();
		const error = await refusal(
			initSnapshotWorktree({
				cwd: env.sandbox.mount("a"),
				baseId: env.base.baseId,
				chain: CHAIN,
				imagePath: join(env.sandbox.root, "elsewhere", "w.img"),
				...env.common,
			}),
		);
		assert.equal(error.code, "invalid-setting");
		assert.equal(error.retryable, false);
	});

	test.skipIf(process.platform === "win32")("is refused through a link", async () => {
		const env = await prepared();
		mkdirSync(env.sandbox.imageDir, { recursive: true });
		mkdirSync(join(env.sandbox.root, "real"));
		symlinkSync(join(env.sandbox.root, "real"), join(env.sandbox.imageDir, "linked"));
		const error = await refusal(
			initSnapshotWorktree({
				cwd: env.sandbox.mount("a"),
				baseId: env.base.baseId,
				chain: CHAIN,
				imagePath: join(env.sandbox.imageDir, "linked", "w.img"),
				...env.common,
			}),
		);
		assert.equal(error.code, "invalid-setting");
		assert.match(error.message, /goes through ".*linked", a link/u);
		assert.equal(error.retryable, false);
	});

	test.skipIf(process.platform !== "linux")(
		"for Atomic's own disk tools must end in this machine's extension, in any case",
		async () => {
			const env = await prepared();
			const { mountController: _controller, ...builtIn } = env.snapshots;
			const init = (imagePath: string) =>
				initSnapshotWorktree({
					cwd: env.sandbox.mount("a"),
					baseId: env.base.baseId,
					chain: CHAIN,
					imagePath: join(env.sandbox.imageDir, imagePath),
					...env.common,
					snapshots: builtIn,
				}).then(
					() => undefined,
					(error: unknown) => error,
				);
			const wrong = await init("w.vhdx");
			assert.ok(isSnapshotError(wrong));
			assert.equal(wrong.code, "invalid-setting");
			assert.match(wrong.message, /doesn't end in "\.img"/u);
			assert.equal(wrong.retryable, false);
			for (const name of ["upper.IMG", "lower.img"]) {
				const other = await init(name);
				assert.ok(!(isSnapshotError(other) && /doesn't end in/u.test(other.message)), String(other));
			}
		},
	);
});

describe("a worktree whose record names an image outside snapshots.imageDir", () => {
	test("is refused with how to save it and move it into the folder", async () => {
		const env = await prepared();
		const mountA = env.sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: env.base.baseId, chain: CHAIN, ...env.common });
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, mountA);
		const outside = join(env.sandbox.root, "outside.img");
		copyFileSync(init.imagePath, outside);
		await writeChainMarker(stateDir, { ...(await readChainMarker(stateDir))!, imagePath: outside });
		const saved = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...env.common });
		assert.ok(!saved.saved && isSnapshotError(saved.error));
		assert.equal(saved.error.code, "invalid-setting");
		assert.equal(
			saved.error.message,
			`The worktree at ${mountA} keeps its image at "${outside}", outside snapshots.imageDir (${env.sandbox.imageDir}), so ` +
				"Atomic doesn't use that image from the worktree's record. Save it by naming the image: " +
				`\`atomic snapshots save --worktree ${quoteShellWord(mountA)} --image ${quoteShellWord(outside)}\` ` +
				`(imagePath in the SDK). Then restore the chain into a new folder, which keeps its image in ${env.sandbox.imageDir}: ` +
				`\`atomic snapshots restore --chain ${CHAIN} --into NEW_DIR\`.`,
		);
		assert.equal(saved.error.retryable, false);
	});
});

describe("a save of a worktree set up with other snapshot storage", () => {
	/** A worktree set up, never saved, with storage A; storage B now configured, which doesn't hold its base. */
	async function moved(extra: object = {}) {
		const env = await prepared();
		const mountA = env.sandbox.mount("a");
		await initSnapshotWorktree({ cwd: mountA, baseId: env.base.baseId, chain: CHAIN, ...env.common });
		const storageB = pathToFileURL(join(env.sandbox.root, "store-b")).toString();
		mkdirSync(join(env.sandbox.root, "store-b"));
		const save = (snapshots: object) =>
			saveSnapshot({
				cwd: mountA,
				chain: CHAIN,
				...env.common,
				snapshots: { ...env.snapshots, ...snapshots, ...extra },
			});
		return { env, mountA, storageB, save };
	}

	test("names the storage it was set up with, without claiming the base is still there", async () => {
		const { env, storageB, save } = await moved();
		const saved = await save({ storage: storageB });
		assert.ok(!saved.saved && isSnapshotError(saved.error));
		assert.equal(saved.error.code, "base-unavailable");
		assert.equal(
			saved.error.message,
			`This worktree's base "${env.base.baseId}" isn't in snapshot storage ${storageB}; the worktree was set up with ` +
				`${env.sandbox.storeUrl}. Set the SDK option snapshots.baseStorage (or snapshots.baseStorage in settings.json) ` +
				`to the storage that holds that base (${env.sandbox.storeUrl}, if it still does) so saves read the base from ` +
				`there, or set the snapshot storage from the SDK option snapshots.storage back to ${env.sandbox.storeUrl}.`,
		);
		assert.equal(saved.error.retryable, false);
	});

	test("passes the error on when bases are kept in their own storage", async () => {
		const { storageB, save } = await moved();
		const saved = await save({ storage: storageB, baseStorage: storageB });
		assert.ok(!saved.saved && isSnapshotError(saved.error));
		assert.doesNotMatch(saved.error.message, /the worktree was set up with/u);
	});

	test("passes the error on when the worktree's record doesn't say where it was set up", async () => {
		const { env, mountA, storageB, save } = await moved();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, mountA);
		const { storageUrl: _storage, ...marker } = (await readChainMarker(stateDir))!;
		await writeChainMarker(stateDir, marker);
		const saved = await save({ storage: storageB });
		assert.ok(!saved.saved && isSnapshotError(saved.error));
		assert.equal(saved.error.code, "base-unavailable");
		assert.doesNotMatch(saved.error.message, /the worktree was set up with/u);
	});

	test("passes the error on when the storage hasn't changed", async () => {
		const { env, save } = await moved();
		rmSync(join(env.sandbox.storeDir, baseMetadataObjectKey(env.base.baseId)));
		const missing = await save({});
		assert.ok(!missing.saved && isSnapshotError(missing.error));
		assert.equal(missing.error.code, "base-unavailable");
		assert.doesNotMatch(missing.error.message, /the worktree was set up with/u);
	});

	test("passes on an error other than a missing base", async () => {
		const { env, storageB, save } = await moved();
		mkdirSync(join(env.sandbox.root, "store-b", "bases"), { recursive: true });
		writeFileSync(join(env.sandbox.root, "store-b", baseMetadataObjectKey(env.base.baseId)), "{ damaged");
		const saved = await save({ storage: storageB });
		assert.ok(!saved.saved && isSnapshotError(saved.error));
		assert.equal(saved.error.code, "corrupt");
	});
});

describe("preparing and fetching a base", () => {
	test.skipIf(process.platform !== "linux")("names Git when it isn't on the PATH it was given", async () => {
		const sandbox = createSnapshotSandbox("atomic-init-edges-");
		const empty = join(sandbox.root, "empty-bin");
		mkdirSync(empty);
		const mock = createMockMount();
		const error = await refusal(
			prepareSnapshotBase({
				repoUrl: "https://example.com/o/r.git",
				imageSizeBytes: IMAGE_BYTES,
				snapshots: snapshotSettings(sandbox, mock.controller),
				agentDir: sandbox.agentDir,
				env: { PATH: empty },
			}),
		);
		assert.match(error.message, /`git` \(from the git package\)/u);
		assert.deepEqual(mock.calls, [], "it refuses before it makes an image");
	});

	test("needs a storage location to upload a base to", async () => {
		const sandbox = createSnapshotSandbox("atomic-init-edges-");
		const { storage: _storage, ...withoutStorage } = snapshotSettings(sandbox, createMockMount().controller);
		const error = await refusal(
			prepareSnapshotBase({
				imageSizeBytes: IMAGE_BYTES,
				snapshots: withoutStorage,
				agentDir: sandbox.agentDir,
				env: {},
			}),
		);
		assert.equal(error.code, "no-storage");
	});

	test.skipIf(process.platform !== "linux")(
		"from an image file, doesn't need the tools that make and mount images",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-init-edges-");
			const empty = join(sandbox.root, "empty-bin");
			mkdirSync(empty);
			mkdirSync(sandbox.imageDir, { recursive: true });
			const source = join(sandbox.imageDir, "source.img");
			writeFileSync(source, Buffer.alloc(2 * BLOCK, 0x5a));
			const { mountController: _controller, ...builtIn } = snapshotSettings(sandbox, createMockMount().controller);
			vi.stubEnv("PATH", empty);
			const built = await prepareSnapshotBase({
				sourceImagePath: source,
				snapshots: builtIn,
				agentDir: sandbox.agentDir,
				env: {},
			});
			assert.equal(built.base.imageBytes, 2 * BLOCK);
		},
	);

	test("fetches a base kept in its own storage, without snapshot storage", async () => {
		const env = await prepared();
		const { storage: _storage, ...withoutStorage } = env.snapshots;
		const fetched = await ensureSnapshotBase({
			baseId: env.base.baseId,
			...env.common,
			snapshots: { ...withoutStorage, baseStorage: env.sandbox.storeUrl },
		});
		assert.equal(fetched.base.baseId, env.base.baseId);
	});

	test("needs a storage location to fetch a base from", async () => {
		const env = await prepared();
		const { storage: _storage, ...withoutStorage } = env.snapshots;
		const error = await refusal(
			ensureSnapshotBase({ baseId: env.base.baseId, ...env.common, snapshots: withoutStorage }),
		);
		assert.equal(error.code, "no-storage");
	});

	test.skipIf(process.platform !== "linux")("leaves no folder of the store open", async () => {
		const env = await prepared();
		const before = openInFolder(env.sandbox.storeDir);
		await ensureSnapshotBase({ baseId: env.base.baseId, ...env.common });
		assert.equal(openInFolder(env.sandbox.storeDir), before);
	});
});
