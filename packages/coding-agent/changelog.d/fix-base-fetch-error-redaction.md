### Security

- When `atomic snapshots base create --repo` or the SDK's `prepareSnapshotBase` can't fetch the repository, the error no longer shows a token from the URL. The error names the repository by its URL without credentials, query, or fragment. When the URL carries credentials, the error doesn't repeat what Git printed, which can hold the URL or what the remote sent. It gives Git's exit code instead. Without credentials, the error keeps Git's first three non-empty lines, so Git's advice is no longer cut off at a blank line ([#7427](https://github.com/bastani-inc/atomic/pull/7427)).
