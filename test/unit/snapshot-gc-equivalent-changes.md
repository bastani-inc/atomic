# Garbage collection: mutation-testing changes that can't change behaviour

Mutation testing changes one piece of code at a time and checks that some test fails. This file lists, one line each,
the changes to `packages/coding-agent/src/core/snapshot-storage/gc.ts` that no test can catch, with the reason. Most
can't change what the collector or a save does. One changes only an exact tie that is safe either way.

## Checks whose other side never happens

- extractBaseCompactKey: changing the default `storageUrl` or `key` to other text can't change behaviour because its only caller passes both.
- extractBaseCompactKey: changing `typeof compactKey !== "string"` to `false` can't change behaviour because a `compactKey` that isn't text never equals the text `dataObjectKey(compactSha256)`, so the next check refuses the record anyway.
- manifestStoreClockMs: changing `lastModifiedMs !== undefined` to `true` can't change behaviour because `undefined > 0` is false, so an unknown time still gives `+Infinity`.
- probeDeleteFence: changing `before === undefined` to `false` can't change behaviour because `touch` returns `false` for an object that isn't there, as publishSnapshot also relies on, so a check object that vanished is reported as interrupted either way.
- probeDeleteFence: changing the cause `"vanished"` to `""`, in either place, can't change behaviour because the cause is only compared with `"lock-expired"`.
- deleteCollectedObjects: changing `kept.length === 0 ? res : …` to always build the second form can't change behaviour because adding no kept keys gives the same lists.
- latestDate: changing `>` to `>=` can't change behaviour because two dates with the same time are the same time.
- collectSnapshotStoreGarbage (locks): changing `storeNow?.getTime()` to `storeNow.getTime()`, `storeNowMs === undefined ? 0 : …` to always subtract, or `storeNowMs !== undefined` to `true` in the check object clean-up can't change behaviour because the lock listing always includes this collector's own lock, written just before it, so the listing always has a store clock.
- collectSnapshotStoreGarbage (locks): changing `lockMeta.key === ownLockKey` to `false` can't change behaviour because this collector's own lock, just written, is never expired and never sorts before itself, so it is never taken for a competing lock. The only difference is one more read of it.
- parseHead and historyManifests: changing `typeof … generation !== "number"` to `false` can't change behaviour because `Number.isSafeInteger` is false for anything that isn't a number.
- readManifestCached: changing `typeof parsed?.version === "number"` to `true` can't change behaviour because the version is only compared with `3`, which only the number 3 equals. Changing `typeof parsed?.generation === "number"` to `true` can't change behaviour because `Number.isSafeInteger` is false for anything that isn't a number.
- readManifestCached: dropping the `?.` from `parsed?.version`, `parsed?.chain` or `parsed?.generation` can't change behaviour because `parsed` is `null` only for a manifest that is the JSON `null`. The `TypeError` that then throws is caught like a parse error, and the manifest is refused as not an object when it is marked.
- readReachableManifest: dropping the `?.` from `expected?.chain` or `expected?.generation`, or changing `expected?.chain !== undefined` to `true`, can't change behaviour because every caller passes `expected`, with the chain from the head's key.
- readReachableManifest: changing `entry === undefined` to `false` in the refusal check can't change behaviour because a missing manifest has already set `problem` to "is missing".
- historyManifests: changing `typeof entry.generation === "number" ? { generation } : {}` to always add `generation` can't change behaviour because its caller passes the generation on only when it isn't `undefined`. The same holds for changing `record.generation !== undefined ? { generation } : {}` in markManifestsAndHeads, because readReachableManifest checks the generation only when it isn't `undefined`.
- markManifestsAndHeads: changing `processedManifests.has(manifestKey)` to `false` in step 2 can't change behaviour because marking a manifest again adds the same keys to the same sets.
- markManifestsAndHeads: changing `entry === undefined` to `false` in step 2, or the text of the error it throws, can't change behaviour because readReachableManifest has already read and cached every manifest step 2 reads, and the cache keeps it for the whole run.
- markManifestsAndHeads: changing `entry.chain !== undefined ? … : undefined` to always look the chain up, `liveChainHeadGen !== undefined` to `true`, or `entry.generation !== undefined` to `true` can't change behaviour because looking up `undefined` finds nothing, and comparing a number with `undefined` is false.
- markManifestsAndHeads: changing `if (recordPrunable)` to `true` can't change behaviour because in the second pass the block runs only for a manifest the first pass already recorded, so recording it again changes nothing.
- collectSnapshotStoreGarbage: changing `noActiveWriters: options.noActiveWriters === true` to `true` can't change behaviour because collection stops before the delete step unless the delete check found the store's fence or the caller said no save runs, and with the fence the delete step doesn't read `noActiveWriters`.

## Manifests a chain still names are kept by more than one step

A chain head names its manifest, and a v3 manifest's history names earlier ones. The collector keeps those manifests,
and what they name, through several steps that back each other up. Removing any one of these can't change behaviour:

- adding the head's manifest to the reachable set, or removing it from the prunable set;
- adding a history manifest to the reachable set, or removing it from the prunable set when a pass reads the history;
- skipping reachable manifests in step 3 (changing that check to `false`, or its `||` to `&&`);
- removing reachable manifests from the prunable set after the second pass.

The reason, step by step:

1. A head's own manifest is at the head's generation, so step 3 never treats it as superseded, and marks what it names.
2. A history manifest that step 3 records as prunable in the first pass is taken out of the prunable set when the second pass reads the same history again.
3. Step 3 of the second pass then marks what it names.
4. Any reachable manifest still recorded as prunable is taken out after the second pass.

## A tie that is safe either way

- probeDeleteFence: changing `performance.now() > lockDeadlineMs` to `>=` changes only a check that ends at exactly the instant its lock expires. Either verdict is safe there. As `>`, the check counts because the lock was still held. As `>=`, the check is reported as interrupted, and an interrupted check deletes nothing.
