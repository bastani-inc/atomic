### Fixed

- On Linux, a private copy of a worktree image that a killed or failed save left mounted (to replay its XFS log) is now detached by the next save or restore and removed with its folder, once the process that made it has ended. Before, the copy and its folder stayed until someone unmounted and removed them by hand. Atomic detaches only an XFS loop mount of exactly the copy the folder records, and its refusal now says you can save again right away.
- Cleaning up what killed saves left never enters a worktree folder other accounts can write, or a log-replay folder that is a link, so a planted link can't point the cleanup at another folder.
