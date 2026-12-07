### Fixed

- A rollback can fail to publish after it has mounted the rolled-back generation. When Atomic then can't show that nothing wrote to that image while it was mounted, as on Windows with the clock stepped back, it now puts the worktree's previous image back and mounts it again. The rolled-back image is kept beside it under a name no clean-up removes, and the error names it. Before, the worktree was left detached, with both images kept and a choice to make ([#7845](https://github.com/bastani-inc/atomic/pull/7845)).
