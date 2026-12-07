# Changes to the host snapshot commands that no test catches, and why

Each line names a one-expression change that no test fails on, and why. Some changes can't change behaviour. Some only
delay an abort, cost work, or differ only in a case the line names. Some only macOS or Windows can show. Some only an
error the tests don't produce can show. The rest need root to reach. The races a fetch or publish can meet
(another program acting at the output, the copy changed or replaced, an abort while storage is slow) are staged by
test/unit/snapshot-host-base-checks.test.ts. The lines are about `packages/coding-agent/src/core/snapshots/host.ts`
unless they name another file.

## Changes that can't change behaviour

- host.ts publishSnapshotBaseFromHandle: changing `options.envHash !== undefined`, `options.repoUrl !== undefined`, `options.head !== undefined`, `options.blueprintHash !== undefined` or `options.signal !== undefined` to `true` can't change behaviour because `publishSnapshotBaseFromDescriptor` treats each of these options set to `undefined` the way it treats a missing one: `envHash ?? computeDefaultEnvHash(...)`, `sanitizeBaseRepoUrl(undefined)` returns `undefined`, and `head`, `blueprintHash` and `signal` are read only when they are set.
- host.ts fetchSnapshotBase: changing `options.signal !== undefined` to `true` where it passes the signal to `ensureLocalBaseImage` can't change behaviour, for the same reason: a `signal` of `undefined` is read as no signal.
- host.ts ownerOnlyOutputPath: changing `dirname(existing) === existing` to `false` can't change behaviour because the walk up stops at the first folder `realpath` resolves, and `realpath("/")` never fails with `ENOENT`.
- host.ts notAFolderOnTheWay: changing `dirname(above) === above` to `false` can't change behaviour because the walk up reaches `/` only after every folder below it failed `stat`, and `stat("/")` never fails, so the walk returns at `/` before this check.
- host.ts holdsExactReadOnlyBase: changing `typeof process.getuid === "function"` to `true` can't change behaviour because a fetch reaches this check only on Linux (`ownerOnlyOutputPath` refuses every other system first), and Node on Linux always has `process.getuid`.
- host.ts writeVerifiedReadOnlyCopy: changing `!st.isFile() || copied.size !== base.imageBytes || copied.sha256 !== base.rawSha256` to `!st.isFile() || false || copied.sha256 !== base.rawSha256` can't change behaviour because a copy of another size can't have the base's SHA-256, so the hash check refuses everything the size check does.
- host.ts writeVerifiedReadOnlyCopy: changing `force: true` to `false` where the scratch folder is removed can't change behaviour because `force` only quiets an error for a path that isn't there. The scratch folder always exists when the removal runs (`mkdtemp` made it before the `try`), and any error the removal throws is ignored (`.catch(() => {})`).
- packages/coding-agent/scripts/check-docs-facts.ts (the snapshot command flags): changing the `""` used when the list of commands that take `--worktree`, or the `HOST_VERBS` table, isn't found to `"Stryker was here!"` can't change behaviour because that text has no quoted word and no `name: [...]` entry either, so both give no commands, as `""` does.

## Changes that only delay an abort, cost work, or differ in one named case

- host.ts publishSnapshotBaseFromHandle: dropping `{ signal }` from the preflight read of `bases/.atomic-preflight`. A signal aborted before the call is thrown the same way by the mount helper call right after it, before anything is sent: both run `signal.throwIfAborted()` first. An abort that arrives during the read lets that read finish. If the read then succeeds, the helper call throws the abort. If the read fails, its storage error is reported in place of the abort. No test aborts during that read.
- packages/coding-agent/src/core/agent-session-extension-bindings.ts reloadAdmitted: changing `options?.reason !== "startup"` to `true`, or `"startup"` to `""`. The reload at startup then also marks the snapshot settings to be read again at the next turn end. When nothing changed them since the open read them, that read finds the same settings and only costs work. When they were edited between the open and the startup reload, that turn end sees the edit, where otherwise only the next reload would. No test edits the settings in that window.
- host.ts holdsExactReadOnlyBase: changing `st.size === base.imageBytes` to `true`. A file of another size is then hashed in full instead of refused at once. Its SHA-256 differs from the base's, so it is refused the same way, unless the hashing fails first: an abort during it, or a read error, is then reported in place of `path-collision`. Nothing is written either way. Something at the output that isn't a regular file, such as a pipe, is refused by the `isFile()` check before its size is looked at, so it is never hashed.

## Changes only macOS or Windows can show

- host.ts ownerOnlyOutputPath: changing `process.platform !== "linux" || uid === undefined` to `false`, to `&&`, or to `false || uid === undefined`, emptying the block that refuses, or emptying its reason text. On Linux the condition is always false, because Node on Linux always has `process.getuid`. On macOS and Windows the refusal is pinned by test/unit/snapshot-host-base-checks.test.ts ("refuses before writing anything, since ACLs could let others rename files in the folder"): on macOS, where `uid` is set, `&&` and `false || uid === undefined` skip it as well.
- host.ts ownerOnlyOutputPath: changing `process.platform !== "linux" || uid === undefined` to `process.platform !== "linux" || false` changes nothing on Linux, macOS or Windows: off Linux the first part is true, and on Linux `uid` is always set.
- host.ts ownerOnlyOutputPath: changing `typeof process.getuid === "function"` to `true` changes nothing on Linux and macOS, which have `process.getuid`. On Windows, which doesn't, calling it throws a `TypeError` in place of the refusal above, and the same test fails there.
- packages/coding-agent/src/core/snapshot-storage/bound-directory.ts bindDirectory: changing the Windows `release: () => Promise.resolve()` to `() => undefined` changes nothing on Linux and macOS, which don't run that branch. On Windows, test/unit/snapshot-bound-directory.test.ts ("release resolves on every platform, and a second release shares the first") fails, because release no longer returns a promise.

## Changes only an error the tests don't produce can show

These differ only when a call fails with an error the tests don't produce. That could be a file removed, or a disk error,
between two calls of one check. It could also be a different error from a seccomp filter (which an unprivileged
program can install), a security module, or the file system. They are untested, not unreachable:

- host.ts notAFolderOnTheWay: emptying the `catch` around `stat` (so every error walks on), changing `error.code === "ENOTDIR" || error.code === "ENOENT"` to `true`, dropping its `ENOENT` part (to `false` or `""`), or changing `=== "ENOENT"` to `!==`. It runs only after `realpath` of the output's folder failed with `ENOTDIR`, so a file stands on the path. Walking up to it, `stat` of each folder fails with `ENOTDIR` until it reaches that file. Another error needs one of the outcomes above.
- host.ts holdsExactReadOnlyBase: replacing the `lstat` error handler with one that takes every error for a folder it may not look inside, or changing `lookError.code === "EACCES" || lookError.code === "EPERM"` to `true`, dropping its `EPERM` part (to `false` or `""`), or changing `=== "EPERM"` to `!==`. It runs right after `open` failed with `EACCES` or `EPERM`. Under the system's own permission checks, `lstat` of the same path then fails with `EACCES` when the folder can't be searched, and succeeds when the file can't be read. Another error needs one of the outcomes above.
- host.ts holdsExactReadOnlyBase: changing `code === "EACCES" || code === "EPERM"` to `code === "EACCES" || false`, or `"EPERM"` to `""`. Each differs only when opening the output fails with `EPERM`. The system's own permission checks refuse this open with `EACCES`, so `EPERM` needs one of the outcomes above.

## Changes that need root to reach

- host.ts writeVerifiedReadOnlyCopy: changing `!st.isFile() || copied.size !== base.imageBytes || copied.sha256 !== base.rawSha256` to `false || copied.sha256 !== base.rawSha256`, or to `!st.isFile() && copied.size !== base.imageBytes || copied.sha256 !== base.rawSha256`. Each differs only when what Atomic opens at the copy's name isn't a regular file and still hashes to the base's SHA-256. The copy's name is in a fresh `mkdtemp` folder that only this user (or root) can write in, and the open doesn't follow a link. The hash reads by position, so a pipe fails with `ESPIPE` and a folder with `EISDIR` before this check. Only a device node could be read there, and only root can make one.
