# Garbage collection: mutation-testing changes that can't change behaviour

Mutation testing changes one piece of code at a time and checks that some test fails. This file lists, one line each,
the changes to `packages/coding-agent/src/core/snapshot-storage/gc.ts` that no test can catch, with the reason. Most
can't change what the collector or a save does. One changes only an exact tie no test can set up.

## Checks whose other side never happens

- extractBaseCompactKey: changing the default `storageUrl` or `key` to other text can't change behaviour because its only caller passes both.
- extractBaseCompactKey: changing `typeof compactKey !== "string"` to `false` can't change behaviour because a `compactKey` that isn't text never equals the text `dataObjectKey(compactSha256)`, so the next check refuses the record anyway.
- manifestStoreClockMs: changing `lastModifiedMs !== undefined` to `true` can't change behaviour because `undefined > 0` is false, so an unknown time still gives `+Infinity`.
- probeDeleteFence: changing the cause `"vanished"` to `""`, in either place, can't change behaviour because the cause is only compared with `"lock-expired"`.
- deleteCollectedObjects: changing `kept.length === 0 ? res : …` to always build the second form can't change behaviour because adding no kept keys gives the same lists.
- latestDate: changing `>` to `>=` can't change behaviour because two dates with the same time are the same time.
- collectSnapshotStoreGarbage (check objects): changing `storeNowMs !== undefined` to `true` in the clean-up of other collectors' check objects can't change behaviour because without a store clock the cutoff is `NaN`, and the comparison with it is false either way.
- parseHead and historyManifests: changing `typeof … generation !== "number"` to `false` can't change behaviour because `Number.isSafeInteger` is false for anything that isn't a number.
- readManifestCached: changing `typeof parsed?.version === "number"` to `true` can't change behaviour because the version is only compared with `3`, which only the number 3 equals. Changing `typeof parsed?.generation === "number"` to `true` can't change behaviour because `Number.isSafeInteger` is false for anything that isn't a number.
- readManifestCached: dropping the `?.` from `parsed?.version`, `parsed?.chain` or `parsed?.generation` can't change behaviour because `parsed` is `null` only for a manifest that is the JSON `null`. The `TypeError` that then throws is caught like a parse error, and the manifest is refused as not an object when it is marked.
- readReachableManifest: dropping the `?.` from `expected?.chain` or `expected?.generation`, or changing `expected?.chain !== undefined` to `true`, can't change behaviour because every caller passes `expected`, with the chain from the head's key.
- readReachableManifest: changing `entry === undefined` to `false` in the refusal check can't change behaviour because a missing manifest has already set `problem` to "is missing".
- historyManifests: changing `typeof entry.generation === "number" ? { generation } : {}` to always add `generation` can't change behaviour because its caller passes the generation on only when it isn't `undefined`. The same holds for changing `record.generation !== undefined ? { generation } : {}` in markManifestsAndHeads, because readReachableManifest checks the generation only when it isn't `undefined`.
- markManifestsAndHeads: changing `processedManifests.has(manifestKey)` to `false` in step 2 can't change behaviour because marking a manifest again adds the same keys to the same sets.
- markManifestsAndHeads: changing `entry === undefined` to `false` in step 2, or the text of the error it throws, can't change behaviour because readReachableManifest has already read and cached every manifest step 2 reads, and the cache keeps it for the whole run.
- markManifestsAndHeads: changing `entry.chain !== undefined ? … : undefined` to always look the chain up, `liveChainHeadGen !== undefined` to `true`, or `entry.generation !== undefined` to `true` can't change behaviour because looking up `undefined` finds nothing, and comparing a number with `undefined` is false.
- collectSnapshotStoreGarbage: changing `noActiveWriters: options.noActiveWriters === true` to `true` can't change behaviour because collection stops before the delete step unless the delete check found the store's fence or the caller said no save runs, and with the fence the delete step doesn't read `noActiveWriters`.

## A manifest a chain still names leaves the prunable set more than once

The collector records superseded manifests as prunable, and takes a manifest out of that set again whenever it finds
a live head or history that names it. Removing any one of these can't change behaviour:

- taking the head's manifest out of the prunable set when a pass reads the head;
- taking a history manifest out of the prunable set when a pass reads the history;
- skipping reachable manifests in step 3 (changing that check to `false`, or its `||` to `&&`);
- taking reachable manifests out of the prunable set after the second pass.

Here is why, step by step:

1. A head's own manifest is at the head's generation, so step 3 never records it as prunable.
2. A history manifest that step 3 records in the first pass is taken out when the second pass reads the same history again, and again after the second pass.
3. A manifest a pass marks reachable is taken out of the prunable set after the second pass, so step 3 recording it again leaves nothing to prune.

Adding a manifest to the reachable set is not in this list. A head can name a manifest that its pass's listing missed,
and only the reachable set keeps what that manifest names.

## A tie no test can set up

- probeDeleteFence: changing `performance.now() > lockDeadlineMs` to `>=` changes only a check that ends at exactly its lock's deadline, to the millisecond of `performance.now()`. As `>`, such a check counts. As `>=`, it is reported as interrupted, and an interrupted check deletes nothing. A test can't end a check at that instant without faking `performance.now()`, which the collector's waits also read.
