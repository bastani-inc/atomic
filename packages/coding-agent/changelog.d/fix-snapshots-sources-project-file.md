### Fixed

- When `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` leaves out project settings but keeps user settings (for example `user,env,flags`), snapshot commands and sessions no longer open the project's `.atomic/settings.json`. They read it to see whether it set snapshot settings, then ignored it.
