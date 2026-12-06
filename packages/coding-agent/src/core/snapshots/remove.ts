/**
 * Removing a chain from snapshot storage: removeSnapshotChain, which the atomic snapshots remove command runs.
 *
 * A removal deletes the chain's head, only while the head is still the one it read (a conditional delete on the
 * head's ETag or generation), so a save that lands in between makes the removal fail instead of being undone. Then
 * it deletes the manifests of the generations that head listed: the collector keeps every manifest whose chain has
 * no head, since it can't tell it from a first save that hasn't moved its head yet. It never deletes data objects. `atomic snapshots collect` reclaims what no remaining chain,
 * history or prepared base names, with its grace period and two mark passes, so another chain's data stays readable.
 * Saves keep their compare-and-swap on the head, so a save that read the removed head fails loudly instead of
 * bringing the chain back.
 */

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
	chainHeadObjectKey,
	collectSnapshotStoreGarbage,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	snapshotStorageError,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import {
	assertHeadMatchesManifest,
	assertValidChainHead,
	buildHeadSummary,
	extractChainHistory,
	loadImageManifestV3,
	resolveEffectiveSnapshotConfig,
} from "./capture.js";
import { readChainMarker, resolveWorktreeStateDir, writeChainMarker } from "./markers.js";
import {
	SnapshotError,
	type SnapshotGenerationRecord,
	type SnapshotHeadSummary,
	type SnapshotSdkOptions,
	toSnapshotError,
} from "./types.js";

export interface RemoveSnapshotChainOptions {
	/** The chain to remove. */
	readonly chain: string;
	/** A folder in the worktree whose chain this may be (default: the current directory). */
	readonly cwd?: string;
	/** If true, reports what a removal would do and removes nothing. */
	readonly dryRun?: boolean;
	/** If true, also removes the chain this worktree saves to; its next save then starts the chain afresh. */
	readonly force?: boolean;
	/**
	 * The caller's assertion that nothing saves to this storage while the removal runs. Needed only on storage that
	 * can't refuse deleting a head that changed after it was read.
	 */
	readonly noActiveWriters?: boolean;
	readonly snapshots?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: Record<string, string | undefined>;
	readonly signal?: AbortSignal;
}

export interface RemoveSnapshotChainReport {
	readonly chain: string;
	readonly storage: string;
	/** True when the chain's head was deleted; false for a dry run. */
	readonly removed: boolean;
	readonly dryRun: boolean;
	readonly head: SnapshotHeadSummary;
	readonly generations: readonly SnapshotGenerationRecord[];
	/**
	 * Bytes of stored objects that only this chain names: what `atomic snapshots collect` deletes once the head is gone
	 * and its grace period has passed. Objects that another chain, its history or a prepared base names aren't counted.
	 */
	readonly reclaimableBytes: number;
	/** True when the chain is the one the worktree at `cwd` saves to. */
	readonly worktreeChain: boolean;
	/** The command that deletes the chain's objects after the removal. */
	readonly collectCommand: string;
}

function collectCommandFor(storage: string): string {
	return `atomic snapshots collect --storage ${storage}`;
}

/**
 * Checks whether `store` refuses a conditional delete whose ETag a later write made stale, on a probe object that
 * no chain uses. Returns false when the stale delete went through.
 */
async function refusesStaleDelete(store: SnapshotObjectStore, signal: AbortSignal | undefined): Promise<boolean> {
	if (typeof store.putConditional !== "function") return false;
	// Under the collector's probe prefix, so a probe an interrupted removal leaves behind expires like the collector's own.
	const key = `locks/probe-${randomUUID()}-0.json`;
	const first = new TextEncoder().encode(JSON.stringify({ probe: 1 }));
	const second = new TextEncoder().encode(JSON.stringify({ probe: 2 }));
	const { createHash } = await import("node:crypto");
	const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
	await store.putIfAbsent(key, first, { sha256: sha(first), size: first.byteLength, signal });
	try {
		const before = await store.head(key, { signal });
		if (before?.etag === undefined) return false;
		await store.putConditional(key, second, {
			sha256: sha(second),
			size: second.byteLength,
			ifMatchEtag: before.etag,
			signal,
		});
		const res = await store.deleteMany([{ key, ifMatchEtag: before.etag }], { signal });
		return res.skippedPrecondition.includes(key);
	} finally {
		await store.deleteMany([key], { signal }).catch(() => {});
	}
}

/**
 * Removes a chain's head from snapshot storage so `atomic snapshots collect` can delete what only that chain names.
 * Throws `SnapshotError`: `no-chain` when the chain has no head, `busy` when it is the chain the worktree at `cwd`
 * saves to and `force` isn't set, `chain-conflict` when the head changed after it was read (nothing is removed), and
 * `request-rejected` when the storage can't refuse a stale delete and `noActiveWriters` isn't set.
 */
export async function removeSnapshotChain(options: RemoveSnapshotChainOptions): Promise<RemoveSnapshotChainReport> {
	const cwd = resolve(options.cwd ?? process.cwd());
	const chain = options.chain;
	const config = await resolveEffectiveSnapshotConfig({
		cwd,
		agentDir: options.agentDir,
		env: options.env,
		sdk: options.snapshots,
		requireStorageWhenEnabled: false,
	});
	if (!config.storage) {
		throw toSnapshotError(snapshotStorageError(config));
	}
	const headKey = chainHeadObjectKey(chain);
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd);
	const localMarker = await readChainMarker(stateDir).catch(() => undefined);
	const worktreeChain = localMarker?.chain === chain;
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
	try {
		const headState = await store.getHead(chain, { signal: options.signal });
		if (!headState) {
			throw new SnapshotError({
				code: "no-chain",
				message: `Chain "${chain}" has no head in ${store.url}, so there is nothing to remove. Run \`atomic snapshots list --chain ${chain}\` to check the chain ID.`,
				retryable: false,
			});
		}
		assertValidChainHead(headState.head, chain);
		if (options.dryRun !== true && worktreeChain && options.force !== true) {
			throw new SnapshotError({
				code: "busy",
				message: `Chain "${chain}" is the chain this worktree saves to; nothing was removed. To remove it anyway, add --force (SDK: force: true): this worktree's next save then starts the chain afresh at generation 1.`,
				retryable: false,
			});
		}
		const headManifest = await loadImageManifestV3(
			store,
			headState.head.snapshotId,
			headState.head.manifestSha256,
			options.signal,
			{ chain, generation: headState.head.generation, isHead: true },
		);
		assertHeadMatchesManifest(chain, headState.head, headManifest);
		const generations = extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256);
		// What collect would delete with this chain's head gone, less what it would delete anyway.
		const [withHead, withoutHead] = await Promise.all([
			collectSnapshotStoreGarbage(store, { dryRun: true, graceSeconds: 0, signal: options.signal }),
			collectSnapshotStoreGarbage(store, {
				dryRun: true,
				graceSeconds: 0,
				excludeChains: new Set([chain]),
				signal: options.signal,
			}),
		]);
		const report = {
			chain,
			storage: store.url,
			dryRun: options.dryRun === true,
			head: buildHeadSummary(headState, headManifest),
			generations,
			reclaimableBytes: Math.max(0, withoutHead.bytesReclaimed - withHead.bytesReclaimed),
			worktreeChain,
			collectCommand: collectCommandFor(store.url),
		};
		if (options.dryRun === true) return { ...report, removed: false };
		const versioned = headState.etag !== undefined || headState.generation !== undefined;
		if (options.noActiveWriters !== true && (!versioned || !(await refusesStaleDelete(store, options.signal)))) {
			throw new SnapshotError({
				code: "request-rejected",
				message: `${store.url} can't refuse deleting a chain head that a save changed after Atomic read it, so nothing was removed while saves might be running. When no machine saves to chain "${chain}", run \`atomic snapshots remove --chain ${chain} --no-active-writers --yes\`.`,
				retryable: false,
			});
		}
		const target = versioned
			? {
					key: headKey,
					...(headState.etag !== undefined ? { ifMatchEtag: headState.etag } : {}),
					...(headState.generation !== undefined ? { ifGenerationMatch: headState.generation } : {}),
				}
			: headKey;
		const res = await store.deleteMany([target], { signal: options.signal });
		if (res.skippedPrecondition.includes(headKey)) {
			throw new SnapshotError({
				code: "chain-conflict",
				conflict: "head-advanced",
				expectedGeneration: headState.head.generation,
				message: `Chain "${chain}" changed after Atomic read it at generation ${headState.head.generation}; nothing was removed. Run \`atomic snapshots remove --chain ${chain} --dry-run\` to see it again.`,
				retryable: false,
			});
		}
		const failure = res.failed.find((f) => f.key === headKey);
		if (failure) {
			throw new SnapshotError({
				code: "io",
				message: `Atomic couldn't remove the head of chain "${chain}" from ${store.url} (${failure.code}: ${failure.message}); nothing else changed.`,
				retryable: true,
			});
		}
		// The manifests only this chain's history names; the collector would keep them for as long as they exist.
		const manifestKeys = [...new Set(generations.map((g) => g.manifestKey))];
		const dropped = await store.deleteMany(manifestKeys, { signal: options.signal });
		if (dropped.failed.length > 0) {
			throw new SnapshotError({
				code: "io",
				message: `The head of chain "${chain}" is removed, but Atomic couldn't delete ${dropped.failed.length} of its ${manifestKeys.length} manifests from ${store.url} (${dropped.failed.map((f) => `${f.key}: ${f.code}`).join("; ")}). \`atomic snapshots collect\` keeps the objects they name until you delete them.`,
				retryable: false,
			});
		}
		if (worktreeChain && localMarker) {
			// The next save finds no head and, with generation 0 recorded, starts the chain afresh instead of refusing.
			await writeChainMarker(stateDir, { ...localMarker, generation: 0, updatedAt: new Date().toISOString() });
		}
		return { ...report, removed: true };
	} finally {
		await store.close();
	}
}
