### Fixed

- Requests to xAI no longer fail with `invalid_client_tool_schema` when a tool schema has `"type": "object"` and a root `anyOf` or `oneOf` whose branches have no `type`. Some MCP servers send this schema. One such tool made every request fail. Atomic adds `"type": "object"` to each such branch in the request. The schema in the request accepts the same arguments as the tool schema ([#8041](https://github.com/bastani-inc/atomic/issues/8041) by [@sina85](https://github.com/sina85))
