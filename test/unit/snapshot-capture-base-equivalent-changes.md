# Changes to capture.ts and base-image.ts that no test can tell apart

Mutation testing of the snapshot save and base code leaves some changes that every test still passes. Each line below
names one such change and why it can't change what a user or another process sees. Every other surviving change has a
test in `snapshot-base-remote-check.test.ts`, `snapshot-base-cache-edges.test.ts` or the other files this change adds.

## base-image.ts

- `verifiedRemoteBaseDir`: renaming the `.verified-reads` folder, or keeping all 64 hex characters of the scope digest
  instead of 32, only moves where this machine keeps its verified-read records. Every read and write of a record goes
  through this one function, and the cache check (`verifyLocalBaseCache`) only looks in 16-character store folders, so
  neither name can collide with anything else in the cache.
- `strongVersion`: `meta?.generation` and `meta?.etag` without the `?.` can't change behaviour, because both callers in
  `assertRemoteBaseIntact` check that the object exists before they ask for its version.
- `readVerifiedRemoteBase`: dropping the `typeof parsed.token === "string"` check can't change behaviour. A record with a
  token that isn't text hands back a value that never equals the text version it is compared with, so the object is
  read again either way.
- `readVerifiedRemoteBase`: emptying the `catch` block can't change behaviour, because the function already returns
  `undefined` when its body ends without a value.
- `assertRemoteBaseIntact`: reading `.code` without `?.` on a failed read only differs when a store rejects with
  `undefined` or `null`, and every store rejects with an `Error`.
- `assertRemoteBaseIntact`: dropping `strongVersion(after) !== version` can't change behaviour. The strong version is made
  from the generation and ETag, and the next two comparisons already refuse whenever either of those changed.
- `admitLocalBaseImage`: the copy is created read-only (`mode: 0o444`) and then made read-only again with `chmod` where
  the platform supports it. Dropping either step, or running `chmod` on every platform, still leaves a read-only file:
  each step alone gives the same mode.
- `scheduleIdleBaseReverify`: `timer.unref()` without `?.` can't change behaviour, because every timer in the runtimes
  Atomic supports has `unref`.
- `reverifyCachedBase`: dropping the `savedStamp.verifiedAtMs !== undefined` check can't change behaviour. Without a
  recorded time, `nowMs - undefined` is `NaN`, and `NaN < interval` is false, so a stamp without a time is checked
  either way.
- `verifyLocalBaseCache`: dropping the `rawSha256 === undefined` check for a file that isn't a stamp can't change
  behaviour. The file then fails the next check, because no readable stamp has an undefined `rawSha256`.
- `buildAndUploadSnapshotBase`: dropping `head !== undefined` from the same-source check can't change behaviour. A
  source needs a repository URL and no copied image, and in that case the checkout has always set `head`.
- `baseSourceRecordKey`: changing the `atomic-base-source-v1` prefix only changes the key every machine running this
  release computes for a source. A record another release wrote under the old key isn't found, so that create builds
  and uploads its base instead of reusing one: the same result, with more work.
- `findBaseForSource`: dropping the size check on the record's metadata, or the byte range on the read, only reads more
  bytes. A record past the limit is still refused when its bytes arrive, because the read check stays. Dropping
  `expectedSha256: null` can't change behaviour either, because stores only check a SHA-256 they find in a data
  object's key, and a source record's key has none.
- `findBaseForSource`: emptying the `catch` around `JSON.parse`, or dropping `typeof parsed !== "object"`, can't change
  behaviour. Unparsable text then leaves `parsed` undefined, and a number, string or boolean has no `version` of 1, so
  the record is refused as stale by the next checks either way.
- `findBaseForSource`: dropping `{ signal }` from the record's size check, or from its read, can't change what a
  cancelled build reports, because the build checks the same signal as soon as the lookup returns.
- `recordBaseForSource`: the record's `contentType` only sets a cloud object's `Content-Type`, which nothing reads
  back.
- `recordBaseForSource`: always passing `ifMatchEtag` or `ifGenerationMatch`, even when the stale record had none,
  passes `undefined`, which every store treats as not set.
- `ensureLocalBaseImage`: making a re-checked cache image read-only with `chmod` on Windows too, or never comparing
  the platform with `win32`, only changes what happens on Windows, where the cache image's mode bits aren't how files
  are protected. The same goes for `installHashedBaseImage`.
- `buildAndUploadSnapshotBase`: copying a source image without `mode: 0o600` can't change who can read it. The copy is
  made inside a folder that `mkdtemp` creates for its owner only, and it is made read-only (`0444`) when it moves into
  the cache.
- `publishSnapshotBaseFromDescriptor`: the `the published base` label only appears in the error for a base whose fields
  are malformed, and every field that check reads is computed here from the image just read and packed.
- `publishSnapshotBaseFromDescriptor` and `uploadCompactBaseObject`: the `contentType` of the base record and of an
  uncompressed base object only sets a cloud object's `Content-Type`, which nothing reads back.
- `publishSnapshotBaseFromDescriptor`: removing the scratch folder without `force` can't change behaviour, because the
  folder was made by `mkdtemp` in the same call and still exists when it is removed.
- `uploadCompactBaseObject`: writing the object again even when it was re-stamped only sends one more conditional write,
  and storage answers it with the object it already holds.
- `reusePublishedBase`: dropping the checks that the stored record names this image's SHA-256 and format can't change
  behaviour. The record is read under the base ID made from this image's format and SHA-256, and reading it refuses a
  record whose own format and SHA-256 don't make that base ID.
- `reusePublishedBase`: not returning early after re-stamping the stored object only rebuilds the object, which packs
  to the same bytes under the same key, and stores it where it already is.
- `reusePublishedBase`: packing a missing object again with a compression mode other than `none` for an uncompressed
  base can't change behaviour, because every mode but `zstd` packs without compression.

## capture.ts

- `projectTrustAsync`: always looking up a saved trust, or answering "not trusted", for a folder with nothing that
  needs trust can't change behaviour. Such a folder has no project settings file Atomic can read, so its project layer
  adds nothing whether or not it counts.
- `projectTrustAsync`: reading the global settings without `projectTrusted: false`, or with `true`, can't change the
  answer, because the default project trust is read from the global settings only.
- `projectMaySetSnapshots`: answering the other way for a settings path whose folder is a file (`ENOTDIR`), or for a
  settings file that can't be parsed, only decides whether project trust is looked up. Neither file adds any settings,
  trusted or not.
- `projectSettingsTrusted`: not refusing the project layer when the settings sources leave the project out can't change
  behaviour. The sources are applied again when the layers are merged, and the status report's own check of the
  project's settings file applies them too.
- `setCliSnapshotFlags`: keeping an empty set of flags instead of none can't change behaviour, because an empty layer
  sets nothing.
- `localStorageWriteProblem`: the error's `retryable` flag isn't part of the status report, which keeps only the error's
  code and message.
- `snapshotStatusInternal`: reading the worktree record's fields without checking that a record was found throws inside
  the same `try` that ignores a missing record, so `last` stays unset either way.
- `snapshotStatusInternal`: counting a failed `lstat` of the image as `undefined` instead of `false` still says the image
  isn't there.
- `snapshotStatusInternal`: reading `raw.resume` without `?.` only differs for a settings file that holds `null`, and the
  error that throws is caught by the same `try` that skips a settings file it can't read.
- `snapshotStatusInternal`: dropping `config.storage !== undefined` from the local storage check can't change behaviour,
  because resolved settings never name local storage without its URL.
- `snapshotStatusInternal`: running the "behind" check without a storage URL or a chain can't change behaviour. Without a
  chain the worktree record's chain never equals it, and without storage the store fails to open, which the check
  ignores.
- `lowDiskSpaceOf`: emptying the `catch` returns `undefined` instead of `{}`, and spreading `undefined` into the save
  report adds nothing either.
- `corruptManifestError`: reading `context.generation` without `?.` can't change behaviour. The context is missing only
  when the chain is too, and the check of the chain comes first.
- `corruptManifestError`: passing `cause: undefined` can't change behaviour, because a snapshot error records a cause only
  when it is given one.
- `loadImageManifestV3`: not passing a snapshot error on unchanged in the `catch` can't change behaviour. It then goes
  through `toSnapshotError`, which returns a snapshot error as it is.
- `appendGenerationHistory`: changing when the list is cut down to the last `keepGenerations` records can't change the
  result. Cutting a list that has no more records than that, or cutting it with no limit set (`slice(NaN)`), keeps every
  record.
- `saveSnapshotInternal`: copying a base image the caller names without `mode: 0o444` can't change who can read it,
  because the copy is made in the save's own scratch folder, which `mkdtemp` creates for its owner only.
- `saveSnapshotInternal`: dropping the size check of the copied base image can't change behaviour. A copy of another
  size has another SHA-256 than the base, which the next check refuses; and the caller's file had the right size when it
  was checked.
- `validateImageManifestV3`: the `-1` that stands for "no compressed size limit" when a chunk's `rawBytes` isn't a whole
  number can't be reached: such a chunk is refused by the checks of `rawBytes` in the same condition, whatever the limit.
- `validateImageManifestV3`: dropping the `typeof ff.generation !== "number"` check of `forkedFrom` can't change
  behaviour, because a generation that isn't a number fails the `Number.isSafeInteger` check right after it.
- `baseInEarlierStorageError`: dropping the `where.storage === undefined` check can't change behaviour, because a save
  needs snapshot storage before it gets this far, so the storage it names is always set.
- `initSnapshotWorktreeInternal`: reading the chain's head without the caller's `signal` can't change what a cancelled
  init reports, because the read of the base record right after it checks the same signal.
- `saveSnapshotInternal` (`imageGenerationAfterSave`): passing `imageGeneration: undefined` when the worktree's record had
  none can't change behaviour, because the record is written as JSON, which leaves an undefined field out.
- `saveSnapshotInternal`: sweeping the state folder of a mount helper's worktree for stale image copies can be dropped
  without changing behaviour. That folder is a worktree folder inside `snapshots.imageDir`, which the save sweeps whole
  right after, and a save refuses an image folder other accounts can change.
- `saveSnapshotInternal`: reading the head again without the caller's `signal` once an idle worktree checked out
  unchanged only matters for a cancel that lands between that check and this read. The base re-stamp right after
  takes the same signal, and with bases kept in their own storage the save then reports the head unchanged, which is
  what it would report had it not been cancelled.
- `saveSnapshotInternal`: the checks of `typeof controller.isMounted` on the way to diffing an image file that isn't
  mounted can't change behaviour, because they only run with Atomic's own controller, which always has `isMounted`.
- `saveSnapshotInternal`: creating the diff without `verify: true` can't change behaviour. Verifying only reads the
  `.bdiff` back to hash it, and the save hashes the `.bdiff` itself when the native call returns no hash.
- `saveSnapshotInternal`: saying the live worktree is still mounted after diffing an image file that isn't mounted can't
  change behaviour. No listing is recorded for such a save, and on release the built-in controller's detach of a folder
  with nothing mounted does nothing.
- `saveSnapshotInternal`: rewriting the worktree's record on an unchanged save without checking that it had one can't
  change behaviour, because a save of a worktree with no record is refused before it gets there.
- `saveSnapshotInternal`: rebuilding a missing base object with a compression mode other than `none` for an
  uncompressed base can't change behaviour, because every mode but `zstd` packs without compression.
- `saveSnapshotInternal`: storing an aged object again even after it was re-stamped only sends a conditional write that
  finds it stored.
- `saveSnapshotInternal`: dropping the size comparison of a rebuilt object can't change behaviour, because objects with
  the same SHA-256 have the same bytes, so the same size.
- `saveSnapshotInternal`: reading the head again after any failed publish, not only a refused head swap, can't change
  what the save reports, because that read is used only for a refused head swap.
- `saveSnapshotInternal`: reading the head after a refused head swap without the caller's `signal` only differs for a
  save cancelled in the instant between the refusal and the read. The save fails either way, and the only other effect is
  whether its save-in-progress record is kept, which the next save checks against the head before it uses it.
- `saveSnapshotInternal`: reporting `writtenWhileDetached` when the key is there but holds nothing can't change the
  report, because the detach adds that key only when something was written.
- `saveSnapshotInternal`: the fallback that asks storage for the stored manifest's time, used when the write that stored
  it came back without the store's time, can't be reached. The local store always gives its time, and the S3, Azure and
  GCS stores take it from the answer's `Date` header, or the last one they saw, which every HTTP server with a clock
  sends (RFC 9110, section 6.6.1).
