### Fixed

- A `settings.json` with `"snapshots": null` no longer breaks snapshot settings with "Cannot convert undefined or null to object": `null` counts as unset, so snapshots stay off. Any other `snapshots` value that isn't an object, such as `true`, `"on"`, or a list, is now refused with `invalid-setting`, naming the file and the fix, instead of being silently ignored. `atomic snapshots on`, `off`, and `storage` replace such a value with a valid block ([#7398](https://github.com/bastani-inc/atomic/pull/7398)).
