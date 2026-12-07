import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	hostForkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	restoreSnapshotInternal,
	type SnapshotError,
	saveSnapshot,
	saveSnapshotInternal,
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
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	removeSnapshotSandboxes();
});

/** The host's record of generation 0 of the worktree a fork starts. */
const RECORD = { v: 1, keyId: "0123456789abcdef", payload: "eyJnIjowfQ", signature: "c2ln" };

/** Every file under `dir` with the SHA-256 of its bytes: what a store holds, to tell whether anything changed it. */
function storeContents(dir: string): Record<string, string> {
	const contents: Record<string, string> = {};
	if (!existsSync(dir)) return contents;
	for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
		const path = join(dir, name);
		if (statSync(path).isFile()) contents[name] = createHash("sha256").update(readFileSync(path)).digest("hex");
	}
	return contents;
}

/**
 * A chain "src" saved at generations 1 and 2 in a store of its own, on a base in a shared base store, and a pool host
 * whose mount helper keeps worktrees in slots, with a store of its own for the chains it saves.
 */
async function forkHost() {
	const sandbox = createSnapshotSandbox("atomic-host-fork-");
	const mock = createMockMount();
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const sourceDir = join(sandbox.root, "source-store");
	const destDir = join(sandbox.root, "dest-store");
	mkdirSync(sourceDir);
	mkdirSync(destDir);
	const elsewhere = {
		snapshots: snapshotSettings(sandbox, mock.controller, {
			storage: pathToFileURL(sourceDir).toString(),
			baseStorage: sandbox.storeUrl,
		}),
		agentDir: sandbox.agentDir,
		env: {},
	};
	const init = await initSnapshotWorktree({
		cwd: sandbox.mount("a"),
		baseId: prepared.base.baseId,
		chain: "src",
		...elsewhere,
	});
	const generations: Buffer[] = [];
	for (const [offset, byte] of [
		[BLOCK * 5, 0x5a],
		[BLOCK * 7, 0x77],
	] as const) {
		writeImageBlock(init.imagePath, offset, byte);
		const saved = await saveSnapshot({ cwd: sandbox.mount("a"), chain: "src", ...elsewhere });
		if (!saved.saved) throw saved.error;
		generations.push(readFileSync(init.imagePath));
	}

	const images = join(sandbox.root, "helper-images");
	const slots = join(sandbox.root, "slots");
	mkdirSync(images);
	mkdirSync(slots);
	const helper = await startStandInMountHelper({
		root: sandbox.root,
		images,
		slots,
		makeSlots: false,
		attest: true,
		onCleanup: (cleanup) => cleanups.push(cleanup),
	});
	const host = {
		snapshots: {
			on: true,
			storage: pathToFileURL(destDir).toString(),
			baseStorage: sandbox.storeUrl,
			baseCacheDir: sandbox.baseCacheDir,
			imageDir: join(sandbox.root, "host-state"),
			imageSizeBytes: IMAGE_BYTES,
			compression: "zstd" as const,
			mountHelper: helper.path,
			mountHelperImageDir: images,
			mountHelperSlotDir: slots,
		},
		agentDir: sandbox.agentDir,
		env: {},
	};
	return {
		sandbox,
		mock,
		helper,
		host,
		sourceUrl: pathToFileURL(sourceDir).toString(),
		sourceDir,
		destDir,
		generations,
		slot: (name: string) => join(slots, `${name}.root`),
		image: (name: string) => join(images, `${name}.img`),
	};
}

async function refusal(run: () => Promise<unknown>): Promise<SnapshotError> {
	try {
		await run();
	} catch (error) {
		assert.ok(isSnapshotError(error), String(error));
		return error;
	}
	assert.fail("expected the fork to refuse");
}

describe.skipIf(process.platform === "win32")("a host fork", () => {
	test("starts a worktree at generation 0 from an older generation, and its first save publishes generation 1 with those files", async () => {
		const pool = await forkHost();
		const sourceBefore = storeContents(pool.sourceDir);
		const forked = await hostForkSnapshot({
			into: pool.slot("w1"),
			fromChain: "src",
			generation: 1,
			from: { storage: pool.sourceUrl },
			expect: RECORD,
			expectGeneration: 0,
			...pool.host,
		});
		assert.equal(forked.generation, 0);
		assert.deepEqual(forked.forkedFrom, {
			chain: "src",
			generation: 1,
			snapshotId: forked.forkedFrom.snapshotId,
		});
		assert.equal(forked.imagePath, pool.image("w1"));
		// The source chain's store is as it was, and nothing was written to the host's.
		assert.deepEqual(storeContents(pool.sourceDir), sourceBefore);
		assert.deepEqual(storeContents(pool.destDir), {});
		// The image holds generation 1's files, attached against the record of generation 0.
		assert.ok(readFileSync(pool.image("w1")).equals(pool.generations[0]!), "the image is generation 1's");
		assert.deepEqual(pool.helper.requests, [
			{ op: "attach", imageId: "w1", slot: "w1", generation: 0, record: RECORD, chain: forked.chain },
		]);

		// The worktree's first save publishes generation 1 of the chain it names, holding the forked files.
		const saved = await saveSnapshotInternal({
			cwd: pool.slot("w1"),
			chain: "dst",
			turn: "turn-1",
			headMustBe: 0,
			...pool.host,
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		assert.equal(saved.generation, 1);
		const restored = await restoreSnapshotInternal({
			cwd: pool.sandbox.mount("check"),
			chain: "dst",
			snapshots: snapshotSettings(pool.sandbox, pool.mock.controller, {
				storage: pool.host.snapshots.storage,
				baseStorage: pool.sandbox.storeUrl,
			}),
			agentDir: pool.sandbox.agentDir,
			env: {},
		});
		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		if (restored.status !== "restored") throw new Error("unreachable");
		assert.ok(
			readFileSync(restored.imagePath).equals(pool.generations[0]!),
			"generation 1 of dst is src's generation 1",
		);
		assert.deepEqual(storeContents(pool.sourceDir), sourceBefore);
	});

	test("forks the head when no generation is named", async () => {
		const pool = await forkHost();
		const forked = await hostForkSnapshot({
			into: pool.slot("w1"),
			fromChain: "src",
			from: { storage: pool.sourceUrl },
			expect: RECORD,
			...pool.host,
		});
		assert.equal(forked.forkedFrom.generation, 2);
		assert.ok(readFileSync(pool.image("w1")).equals(pool.generations[1]!));
	});

	test("forks only into a new worktree, and refuses as the commands it mirrors do", async () => {
		const pool = await forkHost();
		const fork = (extra: object = {}) =>
			hostForkSnapshot({
				into: pool.slot("w1"),
				fromChain: "src",
				from: { storage: pool.sourceUrl },
				expect: RECORD,
				...pool.host,
				...extra,
			});
		writeFileSync(pool.image("w1"), "a worktree already here");
		const kept = await refusal(() => fork());
		assert.equal(kept.code, "chain-conflict");
		assert.equal(readFileSync(pool.image("w1"), "utf8"), "a worktree already here");
		assert.deepEqual(pool.helper.ops, []);

		// A worktree Atomic already has: the second fork into a slot changes nothing there.
		const first = await fork({ into: pool.slot("w3") });
		const placed = readFileSync(pool.image("w3"));
		pool.helper.clear();
		const again = await refusal(() => fork({ into: pool.slot("w3"), imagePath: pool.image("w3b") }));
		assert.equal(again.code, "chain-conflict");
		assert.match(again.message, /Atomic already has a worktree at/u);
		assert.ok(readFileSync(pool.image("w3")).equals(placed));
		assert.equal(existsSync(pool.image("w3b")), false);
		assert.deepEqual(pool.helper.ops, []);
		assert.equal(first.generation, 0);

		const missing = await refusal(() => fork({ into: pool.slot("w2"), fromChain: "nowhere" }));
		assert.equal(missing.code, "no-chain");
		const noGeneration = await refusal(() => fork({ into: pool.slot("w2"), generation: 9 }));
		assert.equal(noGeneration.code, "generation-not-found");
		const wrongGeneration = await refusal(() => fork({ into: pool.slot("w2"), expectGeneration: 1 }));
		assert.equal(wrongGeneration.code, "invalid-setting");
		assert.deepEqual(pool.helper.ops, []);
		assert.equal(existsSync(pool.image("w2")), false);
	});

	test("on the command line, sends nothing to a store and refuses the options of the next save", async () => {
		const pool = await forkHost();
		const run = async (args: string[]) => {
			const lines: string[] = [];
			const code = await runSnapshotsCommand(args, {
				cwd: pool.sandbox.root,
				agentDir: pool.sandbox.agentDir,
				env: {
					ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
					ATOMIC_SNAPSHOTS: "1",
					ATOMIC_SNAPSHOTS_STORAGE: pool.host.snapshots.storage,
					ATOMIC_SNAPSHOTS_BASE_STORAGE: pool.host.snapshots.baseStorage,
					ATOMIC_SNAPSHOTS_IMAGE_DIR: pool.host.snapshots.imageDir,
					ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: pool.host.snapshots.baseCacheDir,
					ATOMIC_SNAPSHOTS_MOUNT_HELPER: pool.helper.path,
					ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: pool.host.snapshots.mountHelperImageDir,
					ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR: pool.host.snapshots.mountHelperSlotDir,
				},
				stdout: (line) => lines.push(line),
				stderr: (line) => lines.push(line),
			});
			return { code, out: lines.join("\n") };
		};
		const record = join(pool.sandbox.root, "record.json");
		writeFileSync(record, JSON.stringify(RECORD));
		const flags = ["--from-chain", "src", "--from-storage", pool.sourceUrl, "--into", pool.slot("w1")];
		for (const refused of [["--head-must-be", "0"], ["--new-chain"], ["--expect-generation", "1"], ["--force"]]) {
			const { code, out } = await run(["host", "fork", ...flags, ...refused]);
			assert.equal(code, 2, out);
		}
		assert.equal((await run(["host-fork", ...flags])).code, 2, "only `snapshots host fork` spells it");
		assert.deepEqual(pool.helper.ops, []);

		const sourceBefore = storeContents(pool.sourceDir);
		const forked = await run([
			"host",
			"fork",
			...flags,
			"--generation",
			"1",
			"--expect",
			record,
			"--expect-generation",
			"0",
			"--json",
		]);
		assert.equal(forked.code, 0, forked.out);
		const report = JSON.parse(forked.out) as Record<string, unknown>;
		assert.equal(report.generation, 0);
		assert.deepEqual(report.forkedFrom, {
			chain: "src",
			generation: 1,
			snapshotId: (report.forkedFrom as { snapshotId: string }).snapshotId,
		});
		assert.equal(report.mountPoint, pool.slot("w1"));
		assert.equal(report.imagePath, pool.image("w1"));
		assert.deepEqual(storeContents(pool.sourceDir), sourceBefore);
		assert.deepEqual(storeContents(pool.destDir), {});
		assert.ok(readFileSync(pool.image("w1")).equals(pool.generations[0]!));
	});

	test("refuses a stack over snapshots.maxDiffBytes before it fetches or places anything", async () => {
		const pool = await forkHost();
		const cacheBefore = storeContents(pool.host.snapshots.baseCacheDir);
		const over = await refusal(() =>
			hostForkSnapshot({
				into: pool.slot("w1"),
				fromChain: "src",
				from: { storage: pool.sourceUrl },
				expect: RECORD,
				...pool.host,
				snapshots: { ...pool.host.snapshots, maxDiffBytes: 1024 },
			}),
		);
		assert.equal(over.code, "image-too-large");
		assert.equal(existsSync(pool.image("w1")), false);
		assert.deepEqual(storeContents(pool.host.snapshots.baseCacheDir), cacheBefore);
		assert.deepEqual(pool.helper.ops, []);
	});

	test("makes nothing in a local store that isn't there, the source's or the base store's", async () => {
		const pool = await forkHost();
		const gone = join(pool.sandbox.root, "no-such-store");
		const fork = (extra: object) =>
			hostForkSnapshot({
				into: pool.slot("w1"),
				fromChain: "src",
				from: { storage: pool.sourceUrl },
				expect: RECORD,
				...pool.host,
				...extra,
			});
		const storageNotFound = (error: unknown) => (error as { code?: unknown }).code === "storage-not-found";
		await assert.rejects(fork({ from: { storage: pathToFileURL(gone).toString() } }), storageNotFound);
		assert.equal(existsSync(gone), false);
		// Another spelling the URL parser takes, with spaces around it and the scheme in capitals.
		const spelled = ` ${pathToFileURL(gone)
			.toString()
			.replace(/^file:/u, "FILE:")} `;
		await assert.rejects(fork({ from: { storage: spelled } }), storageNotFound);
		assert.equal(existsSync(gone), false);
		await assert.rejects(
			fork({ snapshots: { ...pool.host.snapshots, baseStorage: pathToFileURL(gone).toString() } }),
			storageNotFound,
		);
		assert.equal(existsSync(gone), false);
		assert.deepEqual(pool.helper.ops, []);
	});

	test("needs the base's record in the worktree's own base store, which its first save reads", async () => {
		const pool = await forkHost();
		const baseRecords = readdirSync(pool.sandbox.storeDir, { recursive: true, encoding: "utf8" }).filter((name) =>
			/bases[\\/]base-[0-9a-f]+\.json$/u.test(name),
		);
		assert.equal(baseRecords.length, 1, baseRecords.join(", "));
		rmSync(join(pool.sandbox.storeDir, baseRecords[0]!));
		await refusal(() =>
			hostForkSnapshot({
				into: pool.slot("w1"),
				fromChain: "src",
				from: { storage: pool.sourceUrl },
				expect: RECORD,
				...pool.host,
			}),
		);
		assert.equal(existsSync(pool.image("w1")), false);
		assert.deepEqual(pool.helper.ops, []);
	});

	test("keeps its image when the helper refuses the attach, says to check nothing else holds it, and forks again once it's deleted", async () => {
		const pool = await forkHost();
		const fork = () =>
			hostForkSnapshot({
				into: pool.slot("w1"),
				fromChain: "src",
				from: { storage: pool.sourceUrl },
				expect: RECORD,
				...pool.host,
			});
		pool.helper.refuse("attach", "bad-record", "The record doesn't name this image.");
		const refused = await refusal(fork);
		assert.equal(refused.helperCode, "bad-record");
		assert.match(
			refused.message,
			/The mount helper refused the image, which shows only that this fork didn't attach it: Atomic left it at ".*w1\.img"/u,
		);
		assert.match(refused.message, /Check that nothing else holds it before you delete it/u);
		assert.ok(existsSync(pool.image("w1")), "the image stays");
		// Following the advice: the image goes, and the corrected fork runs.
		rmSync(pool.image("w1"));
		pool.helper.answerNormally("attach");
		const forked = await fork();
		assert.equal(forked.generation, 0);
		assert.ok(readFileSync(pool.image("w1")).equals(pool.generations[1]!));
	});

	test("keeps its image, and says how to go on, when it can't tell whether the helper attached it", async () => {
		const pool = await forkHost();
		pool.helper.garble("attach");
		const unknown = await refusal(() =>
			hostForkSnapshot({
				into: pool.slot("w1"),
				fromChain: "src",
				from: { storage: pool.sourceUrl },
				expect: RECORD,
				...pool.host,
			}),
		);
		assert.match(
			unknown.message,
			/may be attached all the same, so Atomic left it at ".*w1\.img" and wrote no record/u,
		);
		assert.ok(readFileSync(pool.image("w1")).equals(pool.generations[1]!));
		assert.deepEqual(pool.helper.ops, ["attach"], "nothing is detached");
	});

	test("refuses a folder with files where Atomic mounts the worktree itself, naming no --force", async () => {
		const pool = await forkHost();
		const into = pool.sandbox.mount("busy");
		mkdirSync(into, { recursive: true });
		writeFileSync(join(into, "notes.txt"), "someone's files");
		const refused = await refusal(() =>
			hostForkSnapshot({
				into,
				fromChain: "src",
				from: { storage: pool.sourceUrl },
				snapshots: snapshotSettings(pool.sandbox, pool.mock.controller, {
					storage: pool.host.snapshots.storage,
					baseStorage: pool.sandbox.storeUrl,
					imageDir: join(pool.sandbox.root, "own-state"),
				}),
				agentDir: pool.sandbox.agentDir,
				env: {},
			}),
		);
		assert.equal(refused.code, "target-not-empty");
		assert.doesNotMatch(refused.message, /--force|force: true/u);
		assert.equal(readFileSync(join(into, "notes.txt"), "utf8"), "someone's files");
		const ownState = join(pool.sandbox.root, "own-state");
		const images = existsSync(ownState)
			? readdirSync(ownState, { recursive: true, encoding: "utf8" }).filter(
					(name) => name.endsWith("worktree.img") && !name.includes(".atomic-restore-lock-"),
				)
			: [];
		assert.deepEqual(images, [], "no image was made");
	});

	test("keeps its image when a mount it runs itself fails, since that alone doesn't show the image is free", async () => {
		const pool = await forkHost();
		const into = pool.sandbox.mount("w-own");
		const failing = {
			...pool.mock.controller,
			mount: async () => {
				throw new Error("the mount failed partway");
			},
		};
		const failed = await refusal(() =>
			hostForkSnapshot({
				into,
				fromChain: "src",
				from: { storage: pool.sourceUrl },
				snapshots: snapshotSettings(pool.sandbox, failing, {
					storage: pool.host.snapshots.storage,
					baseStorage: pool.sandbox.storeUrl,
					imageDir: join(pool.sandbox.root, "own-state"),
				}),
				agentDir: pool.sandbox.agentDir,
				env: {},
			}),
		);
		const left = /left it at "([^"]+)"/u.exec(failed.message)?.[1];
		assert.ok(left !== undefined, failed.message);
		assert.ok(readFileSync(left).equals(pool.generations[1]!), "the image stays");
	});
});
