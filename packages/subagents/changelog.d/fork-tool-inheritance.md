### Breaking Changes

- Forks use all tools enabled in the parent chat, including codemode and MCP. To restrict a subagent to its own tool list, launch it with `context: "fresh"`. A fresh subagent without a tool list inherits the parent’s tools.
