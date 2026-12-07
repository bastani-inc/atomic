### Added

- `directOnlyTools` sandbox option: names of tools your host offers only as direct calls. A script that `execute()` runs and that reads one, such as `tools.contact_supervisor`, fails with `contact_supervisor can't be called from a script; call it directly as a tool.` instead of being told the tool does not exist.
