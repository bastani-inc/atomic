### Fixed

- On Windows, making a worktree image no longer fails when another program attaches or detaches a disk just as diskpart starts, for example when another session saves its worktree: diskpart's "DiskPart encountered an error starting the disk management services" (0x8004240B) now makes Atomic run it again, up to three times. A diskpart failure now shows diskpart's last two lines instead of its version banner.
