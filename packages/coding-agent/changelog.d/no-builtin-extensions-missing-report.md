### Fixed

- Resuming a session with `--no-builtin-extensions` alone now still reports missing tools from discovered extensions in `/tools`, `get_tools`, and the startup unavailable-tools notice, while omitting tools from the suppressed optional built-in extensions.
