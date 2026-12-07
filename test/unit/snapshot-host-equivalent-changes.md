# Changes to the host snapshot code that can't change what it does

Mutation testing changes the code one small step at a time and runs the tests against each change. A change that no test
notices is either a missing test or a change that can't make any difference. This file lists the second kind for the
code a host runs around a save or restore (the secret scan, the host's checks and the programs snapshots need), one line
per change, with the reason it can't make a difference. The last section lists changes that only make the scan read more.

- secret-scan.ts readSecretScanValues: changing `(error as NodeJS.ErrnoException)?.code` to `.code` can't change behaviour because opening the file only ever fails with an `Error`, never `null` or `undefined`.
- secret-scan.ts readSecretScanValues: changing the `"unknown error"` shown for an open error without a code to `""` can't change behaviour because every error opening a file has a code: the system's (`ENOENT`, `ELOOP`) or Node's own for a bad argument (`ERR_INVALID_ARG_VALUE` for a path with a zero byte).
- secret-scan.ts readSecretScanValues: changing `typeof process.getuid === "function"` to `true` can't change behaviour on Linux or macOS, the platforms other than Windows with a built-in mount controller, because Node always has `process.getuid` there, and the owner check doesn't run on Windows. On Android, where Node has no `process.getuid`, the changed check would throw instead of skipping the owner check.
- secret-scan.ts readSecretScanValues: changing `filled < buffer.length` to `<=` can't change behaviour because once the buffer is full the next read asks for no bytes, gets none, and ends the loop.
- secret-scan.ts parseSecretScanValues: changing `typeof parsed === "object"` to `true` can't change behaviour because the other JSON values it lets through, strings, numbers and booleans, have no `values` property, so they are refused as having no "values" list all the same.
- secret-scan.ts parseSecretScanValues: changing `Buffer.from(value, "utf8")` to `Buffer.from(value, "")` can't change behaviour because an empty encoding name means UTF-8.
- secret-scan.ts assertNoSecretsInChangedRanges: removing the filter of empty ranges from the ranges passed to the native scan as changed, or changing `r.length > 0` there to `>= 0`, can't change behaviour because the native scan drops empty changed ranges itself (`merged` in `secret_scan.rs`).
- secret-scan.ts scanReadError: changing `error instanceof SnapshotError` to `false` can't change behaviour because nothing the scan calls throws a `SnapshotError`: loading the native module fails with a plain `Error`, and the native scan rejects with plain errors that carry a code.
- host-guards.ts assertHeadIsExpected: changing `observed !== undefined` to `true` where it adds `headGeneration`, or `options.headUpdatedAt !== undefined` to `true` where it adds `headUpdatedAt`, can't change behaviour because `SnapshotError` leaves out a field whose value is `undefined`.
- host-tools.ts linuxInstallCommand: changing the `[]` looked through without an os-release file to `["Stryker was here"]` can't change behaviour because no distribution has that ID, so the answer is still `undefined`.
- host-tools.ts linuxInstallCommand: changing `id === "amzn"` to `true` in the Amazon Linux 2 check can't change behaviour because the first ID looked at is the os-release file's own ID, so the check that it is `amzn` decides before any `ID_LIKE` entry is reached.
- host-tools.ts linuxInstallCommand: changing `osRelease?.id` to `osRelease.id` can't change behaviour because the loop only runs when there is an os-release file.
- host-tools.ts missingToolsError: changing the `[]` added for a program without a known package to `["Stryker was here"]`, or `packages.length > 0` to `true` or `>= 0`, can't change behaviour because the packages are used only when every program has a known package, and every caller passes at least one program.
- host-tools.ts missingToolsError: changing `process.getuid?.()` to `process.getuid()` can't change behaviour because it runs only on Linux, where `process.getuid` is always a function.
- host-tools.ts missingToolsError: changing `cause !== undefined` to `true` can't change behaviour because `SnapshotError` keeps no cause that is `undefined`.

## Changes that only make the scan read more

These change how much of the image the secret scan reads. On an image that can be read in full they find the same
matches, because a match counts only when it overlaps a byte the save would upload, and the native scan checks that
against the changed ranges themselves, whatever it read. They aren't the same in every other way: reading more takes
longer and uses more of the machine, so a stop can land later in the scan, and a read error in the extra bytes would
refuse a save that the narrower reads would let through.

- secret-scan.ts widenedIntervals: removing the filter of empty ranges, or changing `r.length > 0` to `true` or `>= 0`, only adds a read around each empty range, clamped to the image (the ranges come from the diff of the image, so they lie inside it).
- secret-scan.ts widenedIntervals: changing `merged.length - 1` to `+ 1`, or the merge check `last && next.start <= last.end` to `false`, never joins two reads, so where they overlap the native scan reads those bytes twice; changing `next.start <= last.end` to `<` keeps two reads that touch apart; changing it to `>` joins reads with unchanged bytes between them, and keeps overlapping ones apart; changing it to `true` joins every read into one that also covers the unchanged bytes between them.
- secret-scan.ts assertNoSecretsInChangedRanges: changing `form.bytes.length - 1 + form.edge` to `+ 1` widens each read by two more bytes on each side.
