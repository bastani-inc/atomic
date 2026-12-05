import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	listSnapshotGenerations,
	loadImageManifestV3,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	type SnapshotMountController,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const SEED = Number(process.env.ATOMIC_SNAPSHOT_FUZZ_SEED ?? 20261205);
const RUNS = Number(process.env.ATOMIC_SNAPSHOT_FUZZ_RUNS ?? 3);
const MIB = 1024 * 1024;
const IMAGE = 32 * MIB;
const BLOCK = 4096;

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mockMountController(): SnapshotMountController {
	const mounted = new Map<string, string>();
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(BLOCK, 0x11), 0, BLOCK, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ imagePath, mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(mountPoint, imagePath);
		},
		async unmount({ mountPoint }) {
			mounted.delete(mountPoint);
		},
		async checkpoint({ imagePath, chain, generation }) {
			const clonePath = `${imagePath}.checkpoint.${process.hrtime.bigint()}`;
			copyFileSync(imagePath, clonePath);
			const fd = openSync(clonePath, "r");
			return { fd, handle: { fd, clonePath }, attestation: { checkpointOf: `${chain}@${generation}` } };
		},
		async release({ handle }) {
			const h = handle as { fd: number; clonePath: string };
			try {
				closeSync(h.fd);
			} catch {}
			rmSync(h.clonePath, { force: true });
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

function writeBlock(path: string, offset: number, byte: number, length = BLOCK): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(length, byte), 0, length, offset);
	} finally {
		closeSync(fd);
	}
}

const imageDigest = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("forking and rolling back record only the lineage they create", () => {
	test("a fork of a rolled-back generation restores, and a rollback on the fork is not recorded as a fork", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-fork-rollback-"));
		tempDirs.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const machine = (name: string) => {
			mkdirSync(join(root, name, "agent"), { recursive: true });
			return {
				cwd: join(root, name, "mnt"),
				agentDir: join(root, name, "agent"),
				env: {},
				snapshots: {
					on: true,
					storage: pathToFileURL(store).toString(),
					imageSizeBytes: IMAGE,
					compression: "zstd" as const,
					mountController: mockMountController(),
					baseCacheDir: join(root, name, "bases"),
					imageDir: join(root, name, "images"),
				},
			};
		};

		const a = machine("a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		writeBlock(init.imagePath, BLOCK * 4, 0xaa);
		const first = await saveSnapshot({ ...a, chain: "c1" });
		assert.ok(first.saved, first.saved ? "" : first.error.message);
		const firstImage = imageDigest(init.imagePath);
		writeBlock(init.imagePath, 20 * MIB, 0xbb, 2 * BLOCK);
		const second = await saveSnapshot({ ...a, chain: "c1" });
		assert.ok(second.saved, second.saved ? "" : second.error.message);

		const rolledBack = await rollbackSnapshot({ ...machine("b"), chain: "c1", to: 1 });
		assert.equal(rolledBack.status, "restored");
		assert.ok(rolledBack.status === "restored" && rolledBack.generation === 3);

		const fork = await forkSnapshot({
			...machine("c"),
			fromChain: "c1",
			generation: 3,
			chain: "c1-fork",
		});
		assert.equal(fork.restored?.status, "restored", JSON.stringify(fork.restored));
		assert.ok(fork.restored?.status === "restored");
		assert.equal(imageDigest(fork.restored.imagePath), firstImage);

		const d = machine("d");
		const wake = await restoreSnapshot({ ...d, chain: "c1-fork" });
		assert.equal(wake.status, "restored", JSON.stringify(wake));
		assert.ok(wake.status === "restored");
		assert.equal(wake.generation, 1);
		assert.equal(imageDigest(wake.imagePath), firstImage);

		const listed = await listSnapshotGenerations({ ...machine("e"), chain: "c1-fork" });
		assert.equal(listed.generations.length, 1);
		const generation = listed.generations[0]!;
		assert.deepEqual(generation.forkedFrom, { chain: "c1", generation: 3, snapshotId: rolledBack.snapshotId });
		assert.equal(generation.rolledBackFromGeneration, undefined);
		assert.equal(generation.attestation, undefined, "the helper never checkpointed the fork's first generation");
		const source = await listSnapshotGenerations({ ...machine("e2"), chain: "c1" });
		assert.deepEqual(
			source.generations.map((g) => g.attestation),
			[{ checkpointOf: "c1@1" }, { checkpointOf: "c1@2" }, undefined],
			"saves keep the helper's checkpoint attestation and a rollback records none",
		);

		writeBlock(wake.imagePath, 24 * MIB, 0xcc);
		const forkSecond = await saveSnapshot({ ...d, chain: "c1-fork" });
		assert.ok(forkSecond.saved, forkSecond.saved ? "" : forkSecond.error.message);
		const forkRolledBack = await rollbackSnapshot({ ...machine("f"), chain: "c1-fork", to: 1 });
		assert.equal(forkRolledBack.status, "restored", JSON.stringify(forkRolledBack));
		assert.ok(forkRolledBack.status === "restored");
		assert.equal(imageDigest(forkRolledBack.imagePath), firstImage);
		const rewoken = await restoreSnapshot({ ...machine("g"), chain: "c1-fork" });
		assert.ok(rewoken.status === "restored", JSON.stringify(rewoken));
		assert.equal(rewoken.generation, 3);
		assert.equal(imageDigest(rewoken.imagePath), firstImage);
		const afterRollback = await listSnapshotGenerations({ ...machine("h"), chain: "c1-fork" });
		const latest = afterRollback.generations[afterRollback.generations.length - 1]!;
		assert.equal(latest.generation, 3);
		assert.equal(latest.rolledBackFromGeneration, 1);
		assert.equal(latest.forkedFrom, undefined, "a rollback on the forked chain is not itself a fork");
	}, 120_000);

	test("random saves, rollbacks and forks only ever write manifests that load back, each with only its own attestation", async () => {
		const failures: string[] = [];
		for (let run = 0; run < RUNS; run += 1) {
			const rng = seededRng(SEED + run);
			const root = mkdtempSync(join(tmpdir(), "snap-lineage-"));
			tempDirs.push(root);
			const storeDir = join(root, "store");
			mkdirSync(storeDir, { recursive: true });
			let machines = 0;
			const machine = () => machineIn(root, storeDir, `m${machines++}`);
			const first = machine();
			const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...first });
			const init = await initSnapshotWorktree({ ...first, baseId: prepared.base.baseId, chain: "c0" });
			const owners = new Map<string, { readonly options: ReturnType<typeof machine>; readonly imagePath: string }>([
				["c0", { options: first, imagePath: init.imagePath }],
			]);
			const steps: string[] = [];

			const save = async (chain: string): Promise<void> => {
				const owner = owners.get(chain)!;
				writeBlock(owner.imagePath, BLOCK * Math.floor(rng() * (IMAGE / BLOCK - 1)), 1 + Math.floor(rng() * 255));
				const saved = await saveSnapshot({ ...owner.options, chain });
				if (!saved.saved) throw saved.error;
				steps.push(`save ${chain}`);
			};
			const generationsOf = async (chain: string) =>
				(await listSnapshotGenerations({ ...machine(), chain })).generations.map((g) => g.generation);
			const rollback = async (chain: string, to: number): Promise<number> => {
				const options = machine();
				const restored = await rollbackSnapshot({ ...options, chain, to });
				if (restored.status !== "restored") throw new Error(`rollback of ${chain} to ${to}: ${restored.status}`);
				owners.set(chain, { options, imagePath: restored.imagePath });
				steps.push(`rollback ${chain} to ${to}`);
				return restored.generation;
			};
			const fork = async (chain: string, generation: number): Promise<string> => {
				const target = `c${owners.size}`;
				const options = machine();
				const forked = await forkSnapshot({ ...options, fromChain: chain, generation, chain: target });
				if (forked.restored?.status !== "restored")
					throw new Error(`fork of ${chain}@${generation}: ${forked.restored?.status}`);
				owners.set(target, { options, imagePath: forked.restored.imagePath });
				steps.push(`fork ${chain}@${generation} into ${target}`);
				return target;
			};

			try {
				await save("c0");
				for (let step = 0; step < 6; step += 1) {
					const chain = [...owners.keys()][Math.floor(rng() * owners.size)]!;
					const generations = await generationsOf(chain);
					const roll = rng();
					if (roll < 0.45 || generations.length < 2) await save(chain);
					else if (roll < 0.75) await rollback(chain, generations[Math.floor(rng() * (generations.length - 1))]!);
					else await fork(chain, generations[Math.floor(rng() * generations.length)]!);
					failures.push(
						...(await manifestsThatDoNotLoad(storeDir)).map((f) => `run ${run} [${steps.join(", ")}]: ${f}`),
					);
				}
				const chain = [...owners.keys()][Math.floor(rng() * owners.size)]!;
				await save(chain);
				const rolledBack = await rollback(chain, (await generationsOf(chain))[0]!);
				const forked = await fork(chain, rolledBack);
				await save(forked);
				await rollback(forked, 1);
				failures.push(
					...(await manifestsThatDoNotLoad(storeDir)).map((f) => `run ${run} [${steps.join(", ")}]: ${f}`),
				);
				for (const name of owners.keys()) {
					const woken = await restoreSnapshot({ ...machine(), chain: name });
					if (woken.status !== "restored")
						failures.push(`run ${run}: chain ${name} did not wake (${woken.status})`);
				}
			} catch (error) {
				failures.push(
					`run ${run} [${steps.join(", ")}]: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		assert.deepEqual(failures, [], `seed ${SEED}`);
	}, 300_000);
});

function machineIn(root: string, storeDir: string, name: string) {
	mkdirSync(join(root, name, "agent"), { recursive: true });
	return {
		cwd: join(root, name, "mnt"),
		agentDir: join(root, name, "agent"),
		env: {},
		snapshots: {
			enabled: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE,
			compression: "zstd" as const,
			mountController: mockMountController(),
			baseCacheDir: join(root, name, "bases"),
			imageDir: join(root, name, "images"),
		},
	};
}

/** Loads every stored manifest back through the manifest check and returns what fails, in plain words. */
async function manifestsThatDoNotLoad(storeDir: string): Promise<string[]> {
	const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString() });
	const failures: string[] = [];
	try {
		for (const name of readdirSync(join(storeDir, "manifests"))) {
			const snapshotId = name.replace(/\.json$/u, "");
			const digest = createHash("sha256")
				.update(readFileSync(join(storeDir, "manifests", name)))
				.digest("hex");
			try {
				const manifest = await loadImageManifestV3(store, snapshotId, digest);
				if (manifest.forkedFrom !== undefined && (manifest.generation !== 1 || (manifest.history ?? []).length > 0))
					failures.push(`${snapshotId} records a fork on generation ${manifest.generation}`);
				if (manifest.rolledBackFromGeneration !== undefined && manifest.forkedFrom !== undefined)
					failures.push(`${snapshotId} records both a fork and a rollback`);
				const lineage = manifest.forkedFrom !== undefined || manifest.rolledBackFromGeneration !== undefined;
				const madeFor = `${manifest.chain}@${manifest.generation}`;
				if (lineage && manifest.attestation !== undefined)
					failures.push(`${snapshotId} copies an attestation onto a rollback or fork generation`);
				if (!lineage && JSON.stringify(manifest.attestation) !== JSON.stringify({ checkpointOf: madeFor }))
					failures.push(`${snapshotId} carries an attestation made for another generation than ${madeFor}`);
			} catch (error) {
				failures.push(`${snapshotId} does not load: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	} finally {
		await store.close();
	}
	return failures;
}

type Rng = () => number;
function seededRng(seed: number): Rng {
	let state = seed | 0;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
