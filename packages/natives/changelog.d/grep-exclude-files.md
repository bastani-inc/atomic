### Added

- `grep` takes `excludeFiles`, a list of files to leave unopened, each as `device:inode` in decimal as `stat` reports them. A file is checked with `stat` and skipped before it is opened, whatever path or link reaches it ([#7493](https://github.com/bastani-inc/atomic/pull/7493))
