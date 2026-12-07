### Fixed

- Signing in to an MCP server with a pre-registered OAuth client now works when `oauth.clientId` or `oauth.clientSecret` holds a character such as `:`, `+`, `&`, `=`, `/`, or a space and the authorization server takes the secret in a `Basic` header: Atomic form-encodes both values first, as RFC 6749 §2.3.1 requires. If a server that compares the values without decoding them answers `invalid_client`, Atomic sends the request once more with the values as you set them, for sign-in, refresh, and the revocation on sign-out ([#7241](https://github.com/bastani-inc/atomic/issues/7241))
