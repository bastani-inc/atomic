### Fixed

- Snapshot errors from the SDK and RPC no longer tell you to pass command-line flags. A fork without a source chain asks for `fromChain` or `newChain: true` instead of `--from-chain` or `--new-chain`. A folder that isn't empty, an interrupted restore, a missing chain, a chain head missing from storage, and a save that would upload a base name `force: true`, `chain`, `newChain: true`, or `baseId` in the SDK. An RPC `rollback_snapshot`, which has no force option, isn't told to force. The command line keeps its flags ([#7417](https://github.com/bastani-inc/atomic/pull/7417)).
