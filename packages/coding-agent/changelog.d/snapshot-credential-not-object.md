### Fixed

- A snapshot credential that isn't a credential object (`null`, a string or an array) is refused with `credentials-invalid` and "… snapshot credential must be a JSON object", from RPC `set_snapshots` and from SDK `snapshots.credential` or `snapshots.baseCredential` alike. Before, `null` failed with an internal error reported as `io`, and the SDK accepted a string or an array until storage was first used ([#7579](https://github.com/bastani-inc/atomic/pull/7579)).
