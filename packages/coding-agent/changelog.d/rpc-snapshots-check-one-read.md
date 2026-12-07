### Fixed

- RPC `set_snapshots` reads the snapshot settings once for the state it returns and the storage check that goes with it, so the check always tests the storage of the settings it reports, even when `settings.json` changes during the command.
