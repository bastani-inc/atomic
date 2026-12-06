### Added

- `mcp.json` takes a top-level `environmentPolicy`, with the same fields as the `shellEnvironmentPolicy` setting, to choose which of your environment variables local MCP servers inherit, such as `{ "inherit": "core" }` for only the platform's core variables. A project's policy only narrows the global one, each server's own `env` still applies on top, and a policy of the wrong shape keeps local servers from starting. By default servers inherit your environment, as before, without Atomic's own credentials.
