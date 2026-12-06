### Security

- The credentials Atomic keeps for itself (its engine and Intercom broker values, storage and snapshot credentials, Anthropic workload identity, and the variables storage selections and MCP `oauth.clientSecret` read) stay out of every program Atomic starts, not only shell commands: helpers such as `git`, `rg`, and `fd`, MCP servers that run as local processes, editors, and extension commands run through Atomic. A value an MCP server's `env` sets still reaches it, and Atomic's own processes keep them. The SDK's `createChildProcessEnvironment()` removes them too.
