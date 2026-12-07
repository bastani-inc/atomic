# Changes to the snapshot state-folder code that can't change what it does

Mutation testing changes the code one small step at a time and runs the tests against each change. A change that no test
notices is either a missing test or a change that can't make any difference. This file lists the second kind for the
checks that keep snapshot state folders private (private-state.ts) and the marker files kept in them (markers.ts), one
line per change, with the reason it can't make a difference.

- private-state.ts overlayMounts: changing `separator === -1` to `false` or `-1` to `+1`, `line.slice(0, separator)` to `line`, or `fields.length < 5` to `false` or `<= 5` can't change behaviour because every line of /proc/self/mountinfo has the ` - ` separator and at least six fields before it (mount ID, parent ID, device, root, mount point, options); the only line without it is the empty one after the last newline, whose type is never `overlay`.
- private-state.ts overlayMounts: changing the empty list of mounts or of layers to `["Stryker was here"]` can't change behaviour because a text in the list of mounts has no mount point, so it never holds a folder, and a text in the list of layers isn't an absolute path, and only absolute layer paths are checked.
- private-state.ts overlayMounts: changing `layer !== ""` to `true`, or `""` to `"Stryker was here!"`, can't change behaviour because an empty layer name isn't an absolute path, and only absolute layer paths are checked.
- private-state.ts overlayLayerRefusal: changing the `"/"` that a path under an overlay mounted at `/` must start with to `""` can't change behaviour because every real path is absolute, so it starts with `""` exactly when it starts with `/`.
- private-state.ts posixFolderRefusal and addsNamesRefusal: changing `uid !== undefined` to `true`, or `process.getuid?.()` to `process.getuid()`, can't change behaviour because these run only on Linux and macOS (addsNamesRefusal only on Linux), where `process.getuid` always exists and returns a number.
- private-state.ts assertFoldersAboveKeepPath: changing `!before.has(folder)` to `true` can't change behaviour because folders already checked only go back on the list: each link on it is followed once (`followed` skips it again), so the same folders get the same checks.
- markers.ts mountHelperSlotIn: changing the empty name given to a folder without `.root` to `"Stryker was here!"` can't change behaviour because neither is a valid slot name, so the folder names no slot either way.
- markers.ts isProcessAlive: changing `pid === process.pid` to `false` can't change behaviour because signal 0 to this process's own ID succeeds, so it is reported alive either way.
- markers.ts tempOwnerTag: changing the empty text used for an unreadable machine ID or process ID namespace to `"Stryker was here!"` can't change behaviour because the tag is only compared with the tag the same code computes on the same machine, which uses the same stand-in.
- markers.ts sweepStalePidTempEntries: changing `force: true` to `false` can't change behaviour because the entry was just listed; if another process removed it meanwhile, the error is ignored either way.
- markers.ts sweepStaleWorktreeFolders: changing `() => false` to `() => true` for a worktree folder that can't be looked at can't change behaviour because a folder that can't be read has nothing to sweep: each sweep of it lists nothing and returns.
