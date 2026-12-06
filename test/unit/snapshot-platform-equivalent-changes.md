# Changes to the platform snapshot code that can't change what it does

Mutation testing changes the code one small step at a time and runs the tests against each change. A change that no test
notices is either a missing test or a change that can't make any difference. This file lists the second kind for the
platform and native snapshot code, one line per change, with the reason it can't make a difference.

- image-platform.ts createWindowsMountController unmount: changing `forceWhenOnlyHeldBy?.length` to `true` can't change behaviour because `heldOnlyBy` is false for an empty or missing process list: no program the system names is in it.
- image-platform.ts createWindowsMountController unmount: dropping `!force` from the check before the second, forced detach can't change behaviour because the Windows detach script run with `force` never exits with code 3; it detaches whoever holds the worktree.
- image-platform.ts createMacOsMountController mountedImagePath: dropping the `^` anchor from `/^(.+) on (.+) \(/u` can't change behaviour because a line that matches anywhere also matches from its first character: `(.+)` takes in whatever comes before.
- image-platform.ts createWindowsMountController attachedDevices: dropping the check that PowerShell's last line says `attached` or `detached` can't change behaviour because the script prints one of the two as its last line whenever it exits with code 0; any error stops it with another exit code first.
- windows-directory-security.ts windowsAccessEntries: changing `rights.slice(2)` to `rights` can't change behaviour because `Number.parseInt` with radix 16 skips a leading `0x` or `0X` itself.
- markers.ts readPendingSaveMarker: changing `typeof parsed.generation === "number"` to `true` can't change behaviour because the next check, `Number.isSafeInteger`, is false for anything that isn't a number.
- markers.ts readChainMarker, clearPendingSaveMarker, isProcessAlive and clearRestoreMarker: changing `(error as NodeJS.ErrnoException)?.code` to `.code` can't change behaviour because what they catch is always an `Error` that Node's file, JSON or process functions threw, never `null` or `undefined`.
