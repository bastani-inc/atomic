### Breaking Changes

- `--no-extensions` (`-ne`) keeps Atomic's built-in extensions. It loads no extension or package that settings, the extensions folders, or legacy configuration name, but subagents, MCP, web access, `codemode`, `tool_search`, and llama.cpp now load. A script that used `--no-extensions` for a run without them adds `--no-builtin-extensions` ([#7448](https://github.com/bastani-inc/atomic/issues/7448)):
  ```bash
  atomic --no-extensions --no-builtin-extensions -p "Summarize README.md"
  ```
  In the SDK, `DefaultResourceLoader`'s `noExtensions: true` keeps the built-in extensions the same way. Add `noBuiltinExtensions: true` for a loader without them.

### Added

- `--no-builtin-extensions` leaves out the optional built-in extensions (subagents, MCP, web access, `codemode`, `tool-search`, and llama.cpp) and keeps extensions you installed. Intercom is mandatory and still loads. The SDK's `DefaultResourceLoader` takes the same choice as `noBuiltinExtensions`, and a subagent inherits it from the session that starts it. See [Resource options](/reference/cli#resource-options) ([#7448](https://github.com/bastani-inc/atomic/issues/7448)).
- `-e builtin:NAME` loads any built-in extension by name, including the `subagents`, `mcp`, `web-access`, and `intercom` packages, so `atomic --no-builtin-extensions -e builtin:subagents` adds back one built-in. An unknown name stops startup and lists the names `-e builtin:` takes ([#7448](https://github.com/bastani-inc/atomic/issues/7448)).
