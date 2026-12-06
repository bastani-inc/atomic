### Security

- When `atomic snapshots base create --repo` or the SDK's `prepareSnapshotBase` can't fetch the repository, the error no longer shows a token from the URL. The error names the repository by its URL without credentials, query, or fragment. When the URL carries credentials, the error also leaves out any other URL in Git's message and what the remote server said. It keeps Git's first three non-empty lines, so Git's advice is no longer cut off at a blank line ([#7427](https://github.com/bastani-inc/atomic/pull/7427)).
