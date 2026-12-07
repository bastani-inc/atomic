### Fixed

- An MCP server whose OAuth client secret contains part of an OAuth error code, such as `grant` or `token_type`, now asks you to sign in again after its refresh token is revoked, and a sign-out reports a refresh-token-only revocation correctly. Atomic decides on the exact code the authorization server sends; the code it shows stays redacted ([#7504](https://github.com/bastani-inc/atomic/issues/7504))
