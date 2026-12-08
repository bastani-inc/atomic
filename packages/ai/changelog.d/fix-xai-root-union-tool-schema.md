### Fixed

- xAI models no longer fail every request with `invalid_client_tool_schema` when a tool, such as an MCP tool, has a root `type: "object"` schema whose `anyOf` or `oneOf` branches only list `required` fields. Atomic now sends each such branch with `type: "object"`, which accepts the same arguments.
