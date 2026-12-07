### Fixed

- On Windows, reading `auth.json` or `settings.json` while another Atomic process saves it no longer finds the file missing. A read in that moment found no stored credentials, so the session behaved as not logged in for that read, or found no settings and used the defaults. A read that finds either file missing, or refused, while a save holds the file's lock now waits for that save, as trust decisions already do, for as long as the save keeps trying its rename (about two seconds), and reads again ([#4952](https://github.com/bastani-inc/atomic/issues/4952))
