### Fixed

- Files other Atomic processes read are no longer rewritten in place: the takeover mutex's owner file, the managed npm folder's `package.json` and `.gitignore`, and the `settings.json`, `keybindings.json` and `models.json` that startup migrations update are written under a name of their own and renamed into place, so a process reading one at that moment sees the old file or the new one, never part of it. A settings symlink stays a link, and a file's permissions are kept.
