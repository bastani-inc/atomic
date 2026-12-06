### Security

- When `atomic snapshots base create --repo` or the SDK's `prepareSnapshotBase` can't fetch the repository, the error no longer shows a token from the URL's query string. Git repeats the URL in its message without the credentials but with the query, so the error showed values such as `?sig=…`. Now every URL in Git's message that points at the repository is replaced by the URL Atomic may show, query included. The error also keeps Git's first three non-empty lines, so its advice is no longer cut off at a blank line ([#7427](https://github.com/bastani-inc/atomic/pull/7427)).
