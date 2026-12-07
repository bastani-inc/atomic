/**
 * Removing a chain from snapshot storage: removeSnapshotChain, which the atomic snapshots remove command runs.
 *
 * A removal deletes the chain's head, only while the head is still the one it read (a conditional delete on the
 * head's ETag or generation), so a save that lands in between makes the removal fail instead of being undone. Then
 * it deletes the manifests of the generations that head listed: the collector keeps every manifest whose chain has
 * no head, since it can't tell it from a first save that hasn't moved its head yet. It never deletes data objects. `atomic snapshots cleanup` reclaims what no remaining chain,
 * history or prepared base names, with its grace period and two mark passes, so another chain's data stays readable.
 * Saves keep their compare-and-swap on the head, so a save that read the removed head fails loudly instead of
 * bringing the chain back.
 */

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
	chainHeadObjectKey,
	collectSnapshotStoreGarbage,
	manifestLayerRefs,
	openSnapshotObjectStore,
	parseSnapshotStorageUrl,
	type SnapshotKeptLayer,
	type SnapshotObjectStore,
	snapshotStorageError,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import {
	assertHeadMatchesManifest,
	assertValidChainHead,
	buildHeadSummary,
	extractChainHistory,
	loadImageManifest,
	manifestLayers,
	resolveEffectiveSnapshotConfig,
} from "./capture.js";
import { quoteShellWord } from "./image-platform.js";
import { readChainMarker, resolveWorktreeStateDir, type WorktreeChainMarker, writeChainMarker } from "./markers.js";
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
	/** A folder in the worktree whose chain this may be. Default: the current directory. */
	readonly cwd?: string;
	/** If true, reports what a removal would do and removes nothing. If false, removes the chain. Default: false. */
	readonly dryRun?: boolean;
	/**
	 * If true, also removes a chain that `worktreeChain` reports as `"yes"` or `"unknown"`. For `"yes"`, the worktree's
	 * next save then starts the chain afresh at generation 1; for `"unknown"`, its marker is left as it is. If false,
	 * that chain is refused with `busy`. Default: false.
	 */
	readonly force?: boolean;
	/**
	 * If true, the caller asserts that nothing saves to this storage while the removal runs. Needed only on storage that
	 * can't refuse deleting a head that changed after it was read, which is otherwise refused with `request-rejected`.
	 * Default: false.
	 */
	readonly noActiveWriters?: boolean;
	/** Snapshot settings for this call, over the trusted settings files and environment. Default: none. */
	readonly snapshots?: SnapshotSdkOptions;
	/** Atomic's agent folder, for settings and credentials. Default: `~/.atomic/agent`. */
	readonly agentDir?: string;
	/** Environment variables to read settings from. Default: `process.env`. */
	readonly env?: Record<string, string | undefined>;
	/**
	 * The head a caller showed before asking to remove the chain (a dry run's `head`), or `null` when it showed that the
	 * chain had no head. If set, the removal refuses with `chain-conflict` when the chain's head isn't that generation
	 * and snapshot, or when a head appeared that wasn't shown. Default: not checked.
	 */
	readonly expectHead?: Pick<SnapshotHeadSummary, "generation" | "snapshotId"> | null;
	/**
	 * Cancels the call up to the moment it starts deleting, rejecting with the signal's reason and removing nothing. Once
	 * it has started deleting the head, it finishes and reports `removed: true` or its error.
	 */
	readonly signal?: AbortSignal;
}

export interface RemoveSnapshotChainReport {
	readonly chain: string;
	readonly storage: string;
	/** True when the chain's head was deleted; false for a dry run. */
	readonly removed: boolean;
	readonly dryRun: boolean;
	/** The chain's head, or `undefined` when an earlier removal already deleted it and left manifests behind. */
	readonly head?: SnapshotHeadSummary;
	readonly generations: readonly SnapshotGenerationRecord[];
	/** The manifests of this chain the removal deletes (or deleted): every one whose `chain` is this chain. */
	readonly manifestKeys: readonly string[];
	/**
	 * Bytes of stored objects that only this chain names: what `atomic snapshots cleanup` deletes once the head is gone
	 * and its grace period has passed. Objects that another chain, its history or a prepared base names aren't counted.
	 */
	readonly reclaimableBytes: number;
	/**
	 * The chain's `.bdiff` layers that `atomic snapshots cleanup` keeps after the removal because a kept generation of
	 * another chain (a fork, say) names them, each once with the bytes its chunks take; not counted in `reclaimableBytes`.
	 */
	readonly keptLayers: readonly SnapshotKeptLayer[];
	/**
	 * Whether the worktree at `cwd` saves to this chain in this storage. `"yes"`: its marker names this chain in this
	 * storage (the same URL, or the `file://` folder the removal deletes in, also through a link), or, for a marker that
	 * doesn't record its storage, a generation this chain lists; removing it needs `force`, and its next save then
	 * starts the chain afresh at generation 1. `"unknown"`: its marker names this chain, but Atomic can't tell whether in this storage (a marker
	 * that doesn't record its storage, for a generation this chain doesn't list or on a rerun after an interrupted
	 * removal, which has no list to check; or a recorded storage URL or folder it can't check); removing it needs
	 * `force` and leaves the marker as it is. `"no"`: it saves to another chain or to other storage.
	 */
	readonly worktreeChain: WorktreeChainOwnership;
	/** The command that deletes the chain's objects after the removal, with the storage URL quoted for the shell. */
	readonly cleanupCommand: string;
}

/** Whether a worktree saves to a chain in some storage: see `RemoveSnapshotChainReport.worktreeChain`. */
export type WorktreeChainOwnership = "yes" | "unknown" | "no";

/**
 * Whether the storage at URL `marked` is `store`, opened from URL `storage`: the same URL, or, for `file://` storage,
 * the folder that `marked` names now, once links are followed, is the folder `store` bound and deletes in (by device
 * and file ID). A folder that doesn't exist isn't that one; `undefined` when `marked` can't be read or its folder can't
 * be checked for another reason.
 */
async function sameStorage(marked: string, storage: string, store: SnapshotObjectStore): Promise<boolean | undefined> {
	if (marked === storage) return true;
	let parsed: ReturnType<typeof parseSnapshotStorageUrl>;
	try {
		parsed = parseSnapshotStorageUrl(marked);
	} catch {
		return undefined;
	}
	if (parsed.canonicalUrl === store.url) return true;
	if (parsed.storageType !== "local" || store.storageType !== "local") return false;
	if (store.rootFolderId === undefined) return undefined;
	const bound = await store.rootFolderId();
	try {
		const folder = await stat(parsed.rootDir, { bigint: true });
		return folder.dev === bound.dev && folder.ino === bound.ino;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		return code === "ENOENT" || code === "ENOTDIR" ? false : undefined;
	}
}

/**
 * Whether the worktree with `marker` saves to `chain` in `store` (opened from URL `storage`), whose chain lists
 * `generations`.
 */
async function worktreeOwnership(
	marker: WorktreeChainMarker | undefined,
	chain: string,
	storage: string,
	store: SnapshotObjectStore,
	generations: readonly SnapshotGenerationRecord[],
): Promise<WorktreeChainOwnership> {
	if (marker?.chain !== chain) return "no";
	if (marker.storageUrl !== undefined) {
		const same = await sameStorage(marker.storageUrl, storage, store);
		return same === undefined ? "unknown" : same ? "yes" : "no";
	}
	// A marker written before markers recorded their storage: its own generation, listed by this chain in this
	// storage, shows where the worktree saved it.
	const listed = generations.some(
		(g) =>
			g.generation === marker.generation &&
			g.snapshotId === marker.snapshotId &&
			g.manifestSha256 === marker.manifestSha256,
	);
	return listed ? "yes" : "unknown";
}

/**
 * The manifests whose `chain` is `chain` and that were stored no later than `cutoffMs` on the store's clock: a save
 * that starts the chain again after the removal writes newer ones.
 */
async function chainManifests(
	store: SnapshotObjectStore,
	chain: string,
	cutoffMs: number,
	signal: AbortSignal | undefined,
): Promise<{ readonly keys: string[]; readonly layerIds: Set<string> }> {
	const keys: string[] = [];
	const layerIds = new Set<string>();
	for await (const meta of store.list("manifests/", { signal })) {
		if (!/^manifests\/[A-Za-z0-9._-]+\.json$/u.test(meta.key) || meta.lastModified.getTime() > cutoffMs) continue;
		const raw = await store.get(meta.key, { signal });
		if (raw === undefined) continue;
		try {
			const parsed = JSON.parse(new TextDecoder().decode(raw)) as { readonly chain?: unknown };
			if (parsed.chain === chain) {
				keys.push(meta.key);
				for (const layer of manifestLayerRefs(raw)?.layers ?? []) {
					layerIds.add(layer.rawBdiffSha256);
				}
			}
		} catch {
			// A manifest that isn't JSON names no chain; the collector reports it.
		}
	}
	return { keys: keys.sort(), layerIds };
}

/**
 * Checks whether `store` refuses a conditional delete whose ETag a later write made stale, on a probe object that
 * no chain uses. Returns false when the stale delete went through.
 */
async function refusesStaleDelete(store: SnapshotObjectStore, signal: AbortSignal | undefined): Promise<boolean> {
	if (typeof store.putConditional !== "function") return false;
	// Under the collector's probe prefix, so a probe an interrupted removal leaves behind expires like the collector's own.
	const key = `locks/probe-${randomUUID()}-1.json`;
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
 * Removes a chain from snapshot storage so `atomic snapshots cleanup` can delete what only that chain names: its head,
 * then every manifest whose `chain` is this chain. Run again after an interrupted removal, it deletes the manifests the
 * first run left. Throws `SnapshotError`: `no-chain` when the chain has neither a head nor manifests, `busy` when it is
 * the chain the worktree at `cwd` saves to and `force` isn't set, `chain-conflict` when the head isn't the one read or
 * expected (nothing is removed), and `request-rejected` when the storage can't refuse a stale delete and
 * `noActiveWriters` isn't set.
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
	const storage = config.storage;
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd);
	// A marker that can't be read fails the removal: guessing "no marker" could skip the --force guard.
	const localMarker = await readChainMarker(stateDir);
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
	try {
		const headState = await store.getHead(chain, { signal: options.signal });
		// Manifests stored after this moment belong to a save that starts the chain again after the removal.
		const cutoffMs = (headState?.storeNow ?? new Date()).getTime();
		if (headState) assertValidChainHead(headState.head, chain);
		const changed = (detail: string) =>
			new SnapshotError({
				code: "chain-conflict",
				conflict: "head-advanced",
				...(headState ? { expectedGeneration: headState.head.generation } : {}),
				message: `Chain "${chain}" ${detail}; nothing was removed. Run \`atomic snapshots remove --chain ${quoteShellWord(chain)} --dry-run\` to see it again.`,
				retryable: false,
			});
		const expected = options.expectHead;
		if (expected === null && headState) {
			throw changed(`has a head at generation ${headState.head.generation} that wasn't there when it was shown`);
		}
		if (
			expected !== undefined &&
			expected !== null &&
			(headState?.head.generation !== expected.generation || headState.head.snapshotId !== expected.snapshotId)
		) {
			throw changed(
				headState
					? `is at generation ${headState.head.generation}, not the generation ${expected.generation} shown before`
					: "lost its head since it was shown",
			);
		}
		let head: SnapshotHeadSummary | undefined;
		let generations: readonly SnapshotGenerationRecord[] = [];
		const headLayerIds = new Set<string>();
		if (headState) {
			const headManifest = await loadImageManifest(
				store,
				headState.head.snapshotId,
				headState.head.manifestSha256,
				options.signal,
				{ chain, generation: headState.head.generation, isHead: true },
			);
			assertHeadMatchesManifest(chain, headState.head, headManifest);
			head = buildHeadSummary(headState, headManifest);
			generations = extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256);
			for (const layer of manifestLayers(headManifest)) {
				headLayerIds.add(layer.rawBdiffSha256);
			}
		}
		const worktreeChain = await worktreeOwnership(localMarker, chain, storage, store, generations);
		if (options.dryRun !== true && worktreeChain !== "no" && options.force !== true) {
			throw new SnapshotError({
				code: "busy",
				message:
					worktreeChain === "yes"
						? `Chain "${chain}" is the chain this worktree saves to; nothing was removed. To remove it anyway, run the command again with --force (or pass \`force: true\`); this worktree's next save then starts the chain afresh at generation 1.`
						: `Chain "${chain}" may be the chain this worktree saves to: its marker names this chain, but Atomic can't tell whether in this storage; nothing was removed. To remove it anyway, run the command again with --force (or pass \`force: true\`). The marker is left as it is, so if this worktree saves to this chain, its next save stops with head-missing; run \`atomic snapshots save --new-chain\` in it then to start the chain afresh.`,
				retryable: false,
			});
		}
		const { keys: manifestKeys, layerIds: chainLayerIds } = await chainManifests(
			store,
			chain,
			cutoffMs,
			options.signal,
		);
		for (const id of headLayerIds) chainLayerIds.add(id);
		if (!headState && manifestKeys.length === 0) {
			throw new SnapshotError({
				code: "no-chain",
				message: `Chain "${chain}" has no head and no manifests in ${store.url}, so there is nothing to remove. Run \`atomic snapshots list --chain ${quoteShellWord(chain)}\` to check the chain ID.`,
				retryable: false,
			});
		}
		// What cleanup would delete with this chain removed, less what it would delete anyway.
		const [withChain, withoutChain] = await Promise.all([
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
			...(head ? { head } : {}),
			generations,
			manifestKeys,
			reclaimableBytes: Math.max(0, withoutChain.bytesReclaimed - withChain.bytesReclaimed),
			keptLayers: (withoutChain.keptLayers ?? []).filter((layer) => chainLayerIds.has(layer.rawBdiffSha256)),
			worktreeChain,
			cleanupCommand: `atomic snapshots cleanup --storage ${quoteShellWord(store.url)}`,
		};
		if (options.dryRun === true) return { ...report, removed: false };
		if (!headState && options.noActiveWriters !== true) {
			// A first save also stores its manifest before it creates the head, so manifests without a head may be a save
			// in progress rather than what an earlier removal left: delete them only when nothing saves.
			throw new SnapshotError({
				code: "request-rejected",
				message: `Chain "${chain}" has no head but ${manifestKeys.length} manifest(s), which may belong to a save that is starting the chain right now; nothing was removed. When no machine saves to chain "${chain}", run the same command with --no-active-writers.`,
				retryable: false,
			});
		}
		const versioned = headState !== undefined && (headState.etag !== undefined || headState.generation !== undefined);
		if (
			headState &&
			options.noActiveWriters !== true &&
			(!versioned || !(await refusesStaleDelete(store, options.signal)))
		) {
			throw new SnapshotError({
				code: "request-rejected",
				message: `${store.url} can't refuse deleting a chain head that a save changed after Atomic read it, so nothing was removed while saves might be running. When no machine saves to chain "${chain}", run the same command with --no-active-writers.`,
				retryable: false,
			});
		}
		// The last point a stop is taken: from here the removal deletes, and it finishes rather than stop half way.
		options.signal?.throwIfAborted();
		if (headState) {
			const target = versioned
				? {
						key: headKey,
						...(headState.etag !== undefined ? { ifMatchEtag: headState.etag } : {}),
						...(headState.generation !== undefined ? { ifGenerationMatch: headState.generation } : {}),
					}
				: headKey;
			const res = await store.deleteMany([target]);
			if (res.skippedPrecondition.includes(headKey)) {
				throw changed(`changed after Atomic read it at generation ${headState.head.generation}`);
			}
			const failure = res.failed.find((f) => f.key === headKey);
			if (failure) {
				throw new SnapshotError({
					code: "io",
					message: `Atomic couldn't remove the head of chain "${chain}" from ${store.url} (${failure.code}: ${failure.message}); nothing else changed.`,
					retryable: true,
				});
			}
		}
		// The head is gone: from now on the next save finds no head and, with generation 0 recorded, starts the chain
		// afresh instead of refusing, also when deleting the manifests below fails and the removal is run again. Only a
		// marker that still names this chain in this storage is reset.
		// A read error stops here, before the manifests go, so running the command again still finds them and resets it.
		const liveMarker = worktreeChain === "yes" ? await readChainMarker(stateDir) : undefined;
		if (
			liveMarker !== undefined &&
			liveMarker.generation > 0 &&
			(await worktreeOwnership(liveMarker, chain, storage, store, generations)) === "yes"
		) {
			await writeChainMarker(stateDir, { ...liveMarker, generation: 0, updatedAt: new Date().toISOString() });
		}
		// The collector keeps every manifest whose chain has no head, so the removal deletes them. A failure here leaves
		// the head removed; running the same command again deletes what is left.
		const dropped = await store.deleteMany(manifestKeys);
		if (dropped.failed.length > 0) {
			throw new SnapshotError({
				code: "io",
				message: `Chain "${chain}" has no head now, but Atomic couldn't delete ${dropped.failed.length} of its ${manifestKeys.length} manifests from ${store.url} (${dropped.failed.map((f) => `${f.key}: ${f.code}`).join("; ")}). Run the same command again to delete the rest.`,
				retryable: true,
			});
		}
		return { ...report, removed: true };
	} finally {
		await store.close();
	}
}
