### Breaking Changes

- `--no-extensions` (`-ne`) keeps Atomic's built-in extensions. It loads no extension from settings, packages, the extensions folders, or legacy configuration, but subagents, MCP, web access, `codemode`, `tool_search`, and llama.cpp now load. A script that used `--no-extensions` for a run without them adds `--no-builtin-extensions` ([#7470](https://github.com/bastani-inc/atomic/pull/7470)):
  ```bash
  atomic --no-extensions --no-builtin-extensions -p "Summarize README.md"
  ```
  In the SDK, `DefaultResourceLoader`'s `noExtensions: true` keeps the built-in extensions the same way. Add `noBuiltinExtensions: true` for a loader without them. Because the MCP client is a built-in extension, the servers in your `mcp.json` files connect under `--no-extensions`; add `--no-mcp` to keep them off. The MCP servers that the excluded packages declare don't start.

### Added

- `--no-builtin-extensions` leaves out the optional built-in extensions (subagents, MCP, web access, `codemode`, `tool-search`, and llama.cpp) and keeps extensions you installed. Intercom is mandatory and still loads. The SDK's `DefaultResourceLoader` takes the same choice as `noBuiltinExtensions`, and a subagent inherits it from the session that starts it. `createAgentSession` keeps adding its shipped packages to a loader you pass it; choose them with its `builtins` option. See [Resource options](/reference/cli#resource-options) ([#7470](https://github.com/bastani-inc/atomic/pull/7470)).
- `-e builtin:NAME` loads any built-in extension by name, including the `subagents`, `mcp`, `web-access`, and `intercom` packages, so `atomic --no-builtin-extensions -e builtin:subagents` adds back one built-in. An unknown name fails to load like any extension, ending a print or standalone RPC run with exit code 1, and the error lists the names `-e builtin:` takes ([#7470](https://github.com/bastani-inc/atomic/pull/7470)).

### Fixed

- `/tools` and RPC `get_tools` name the package of a tool from Intercom, subagents, or web access, such as `bundled package "intercom"`, when Atomic adds the package itself: Intercom under `--no-builtin-extensions`, and every bundled package on a resource loader you pass to `createAgentSession`. They said `bundled package "local"` ([#7470](https://github.com/bastani-inc/atomic/pull/7470)).
