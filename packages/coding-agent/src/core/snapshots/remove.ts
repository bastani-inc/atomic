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
import { quoteShellWord } from "./image-platform.js";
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
	/** A folder in the worktree whose chain this may be. Default: the current directory. */
	readonly cwd?: string;
	/** If true, reports what a removal would do and removes nothing. If false, removes the chain. Default: false. */
	readonly dryRun?: boolean;
	/**
	 * If true, also removes the chain the worktree at `cwd` saves to; that worktree's next save then starts the chain
	 * afresh at generation 1. If false, that chain is refused with `busy`. Default: false.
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
	/** Cancels the call. A removal that has already deleted the head still reports `removed: true` or its error. */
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
	 * Bytes of stored objects that only this chain names: what `atomic snapshots collect` deletes once the head is gone
	 * and its grace period has passed. Objects that another chain, its history or a prepared base names aren't counted.
	 */
	readonly reclaimableBytes: number;
	/** True when the chain is the one the worktree at `cwd` saves to. */
	readonly worktreeChain: boolean;
	/** The command that deletes the chain's objects after the removal, with the storage URL quoted for the shell. */
	readonly collectCommand: string;
}

/**
 * The manifests whose `chain` is `chain` and that were stored no later than `cutoffMs` on the store's clock: a save
 * that starts the chain again after the removal writes newer ones.
 */
async function chainManifestKeys(
	store: SnapshotObjectStore,
	chain: string,
	cutoffMs: number,
	signal: AbortSignal | undefined,
): Promise<string[]> {
	const keys: string[] = [];
	for await (const meta of store.list("manifests/", { signal })) {
		if (!/^manifests\/[A-Za-z0-9._-]+\.json$/u.test(meta.key) || meta.lastModified.getTime() > cutoffMs) continue;
		const raw = await store.get(meta.key, { signal });
		if (raw === undefined) continue;
		try {
			const parsed = JSON.parse(new TextDecoder().decode(raw)) as { readonly chain?: unknown };
			if (parsed.chain === chain) keys.push(meta.key);
		} catch {
			// A manifest that isn't JSON names no chain; the collector reports it.
		}
	}
	return keys.sort();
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
 * Removes a chain from snapshot storage so `atomic snapshots collect` can delete what only that chain names: its head,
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
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd);
	// A marker that can't be read fails the removal: guessing "no marker" could skip the --force guard.
	const localMarker = await readChainMarker(stateDir);
	// The worktree saves to this chain only when its marker names the chain in this storage (a marker written before
	// storage URLs were recorded counts as this storage, which only makes the removal ask for --force).
	const worktreeChain =
		localMarker?.chain === chain &&
		(localMarker.storageUrl === undefined || localMarker.storageUrl === config.storage);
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
		if (options.dryRun !== true && worktreeChain && options.force !== true) {
			throw new SnapshotError({
				code: "busy",
				message: `Chain "${chain}" is the chain this worktree saves to; nothing was removed. To remove it anyway, run the command again with --force (or pass \`force: true\`); this worktree's next save then starts the chain afresh at generation 1.`,
				retryable: false,
			});
		}
		let head: SnapshotHeadSummary | undefined;
		let generations: readonly SnapshotGenerationRecord[] = [];
		if (headState) {
			const headManifest = await loadImageManifestV3(
				store,
				headState.head.snapshotId,
				headState.head.manifestSha256,
				options.signal,
				{ chain, generation: headState.head.generation, isHead: true },
			);
			assertHeadMatchesManifest(chain, headState.head, headManifest);
			head = buildHeadSummary(headState, headManifest);
			generations = extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256);
		}
		const manifestKeys = await chainManifestKeys(store, chain, cutoffMs, options.signal);
		if (!headState && manifestKeys.length === 0) {
			throw new SnapshotError({
				code: "no-chain",
				message: `Chain "${chain}" has no head and no manifests in ${store.url}, so there is nothing to remove. Run \`atomic snapshots list --chain ${quoteShellWord(chain)}\` to check the chain ID.`,
				retryable: false,
			});
		}
		// What collect would delete with this chain removed, less what it would delete anyway.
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
			worktreeChain,
			collectCommand: `atomic snapshots collect --storage ${quoteShellWord(store.url)}`,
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
		if (headState) {
			const versioned = headState.etag !== undefined || headState.generation !== undefined;
			if (options.noActiveWriters !== true && (!versioned || !(await refusesStaleDelete(store, options.signal)))) {
				throw new SnapshotError({
					code: "request-rejected",
					message: `${store.url} can't refuse deleting a chain head that a save changed after Atomic read it, so nothing was removed while saves might be running. When no machine saves to chain "${chain}", run the same command with --no-active-writers.`,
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
		const liveMarker = worktreeChain ? await readChainMarker(stateDir) : undefined;
		if (
			liveMarker !== undefined &&
			liveMarker.chain === chain &&
			liveMarker.storageUrl === config.storage &&
			liveMarker.generation > 0
		) {
			await writeChainMarker(stateDir, { ...liveMarker, generation: 0, updatedAt: new Date().toISOString() });
		}
		// The collector keeps every manifest whose chain has no head, so the removal deletes them. A failure here leaves
		// the head removed; running the same command again deletes what is left.
		const dropped = await store.deleteMany(manifestKeys, { signal: options.signal });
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
