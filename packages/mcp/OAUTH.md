# MCP OAuth authentication

This guide is for developers configuring OAuth sign-in or provider-token authentication for streamable HTTP Model Context Protocol (MCP) servers in Atomic. For stdio servers, tool exposure, and extension access, see [the MCP package README](README.md) and [MCP servers](https://docs.bastani.ai/mcp-servers).

Atomic supports OAuth authorization-code login with Proof Key for Code Exchange (PKCE), authorization server discovery, dynamic client registration, token refresh, and token revocation for HTTP MCP servers. Most servers need only a URL:

```json
{ "mcpServers": { "sentry": { "url": "https://mcp.sentry.dev/mcp" } } }
```

OAuth applies when the server has no static `Authorization` header or provider-token configuration. Keep personal credentials in user-global configuration, not shared project files.

## Sign in and out

Run `/mcp login sentry`, select the server in `/mcp` and choose **Sign in**, or run `atomic mcp login sentry` from a shell. Session commands without a name choose an eligible server when unambiguous or ask you to select one; shell commands require a server name.

Atomic opens the browser and displays a clickable authorization URL. Approve access in the browser. If it runs on another machine, such as a Secure Shell (SSH) client, paste the complete URL it was redirected to into Atomic's waiting sign-in prompt. Atomic validates the state and issuer before exchanging the code, and exchanges the code only at the token endpoint where the sign-in started. Treat both authorization and redirect URLs as sensitive.

Successful login reconnects the server. Session login requires an interactive UI; shell login opens the browser without starting a session. Sign in before unattended work. Shell login waits up to 300 seconds by default; use `--timeout <seconds>` to change that budget. A running session uses new credentials on its next turn. If a server requests additional scope later, sign in again.

To sign out, run `/mcp logout sentry`, choose **Sign out** in `/mcp`, or run `atomic mcp logout sentry`. Atomic deletes the stored credentials first, then—when the issuing authorization server offers token revocation (RFC 7009)—revokes the refresh token and access token at the server's `revocation_endpoint` (using the OAuth client they were issued to). Because deletion runs first, an interrupted or failing revocation leaves nothing stored: `atomic mcp logout` exits `0` after deletion and prints a warning on stderr if revocation couldn't complete, so you can revoke Atomic's access in your provider's account settings. See [Sign out of an MCP server](https://docs.bastani.ai/mcp-servers#sign-out-of-an-mcp-server).

## Pre-registered clients

For servers without dynamic client registration, configure `oauth` fields in `mcp.json`:

```json
{
  "mcpServers": {
    "example": {
      "url": "https://mcp.example.com/mcp",
      "oauth": {
        "clientId": "registered-client",
        "clientSecret": "${EXAMPLE_SECRET}",
        "callbackPort": 8765,
        "scope": "read write"
      }
    }
  }
}
```

`clientSecret` is optional. It can reference an environment variable or use a whole-value `!command` expression. The redirect URI must match the client's registration.

When the authorization server takes the secret in a `Basic` header (`client_secret_basic`), Atomic form-encodes `clientId` and `clientSecret` before joining them, as RFC 6749 §2.3.1 requires. If that changes either value and the server answers `invalid_client`, Atomic sends the request once more with the values as you set them, for servers that don't decode them.

The following table lists every supported `oauth` option:

| Option | Meaning |
| --- | --- |
| `clientId` | Pre-registered client ID. Omit it for dynamic registration. |
| `clientSecret` | Optional secret for a confidential client. |
| `scope` | Space-separated scopes when the server doesn't advertise them. Later requests are added to this value. |
| `clientName` | Dynamic registration name, default `atomic`. Sign out before registering under a changed name. |
| `callbackPort` | Port for `http://127.0.0.1:<port>/callback`. |
| `callbackUrl` | Another registered loopback redirect URI. |
| `authServerMetadataUrl` | Trusted authorization server metadata document to use instead of discovery. |

`callbackUrl` must use HTTP on `localhost`, `127.0.0.1`, or `[::1]`, without query or fragment. Atomic sends it as written. If it omits a port, Atomic adds `callbackPort` or a free port, as allowed for loopback redirects by RFC 8252. Use a fixed port when the client registration requires an exact URI.

## Override authorization server discovery

Atomic normally finds the authorization server through protected resource metadata and checks its metadata issuer. If a server advertises the wrong authorization server or none, configure the correct metadata document:

```json
{
  "mcpServers": {
    "example": {
      "url": "https://mcp.example.com/mcp",
      "oauth": {
        "authServerMetadataUrl":
          "https://example.okta.com/.well-known/openid-configuration"
      }
    }
  }
}
```

The document can use RFC 8414 or OpenID Connect discovery. Atomic trusts it as configured, including its issuer, so only point it at a document you trust. A metadata document you set in `authServerMetadataUrl` after signing in doesn't control where sign-out revokes the tokens; sign-out uses the issuer's own discovered metadata (or the revocation endpoint recorded when the tokens were issued if the issuer publishes no metadata). Authorization server issuers, metadata documents, and authorization, token, revocation, and registration endpoints must use HTTPS except for HTTP on `localhost`, `127.0.0.1`, or `[::1]`.

An authorization response's `iss` must name the flow's authorization server. If the metadata promises `authorization_response_iss_parameter_supported`, the response must include `iss`. Mismatched or required-but-missing issuers are rejected before code exchange under RFC 9207, and when no authorization server metadata was discovered any `iss` is rejected because there is no issuer to compare it with. Pasted redirect URLs have the same checks as browser callbacks.

## Tokens and refresh

Credentials are stored in `~/.atomic/agent/mcp-auth.json`, keyed by server name and URL. A URL-only entry from an older version moves to the first server that loads it. `ATOMIC_CODING_AGENT_DIR` relocates the agent directory.

Each saved sign-in records where it came from (`issuedBy`): the authorization server issuer, its token endpoint, the protected resource, the OAuth client ID, and any revocation endpoint advertised at issuance. Atomic enforces these credential-binding and redirect rules:

- Atomic sends a saved client registration and refresh token only to the token endpoint that issued them, and exchanges an authorization code only at the token endpoint where the sign-in started.
- If the MCP server names a different authorization server, token endpoint, or protected resource—or if an earlier version of Atomic saved the sign-in without recording its issuer—Atomic removes the saved sign-in without sending it anywhere and asks you to sign in again, showing the reason in `/mcp`, `atomic mcp list`, and `atomic mcp login`. See [Sign in again after the authorization server changes](https://docs.bastani.ai/mcp-servers#sign-in-again-after-the-authorization-server-changes).
- Token, revocation, and client-registration requests never follow redirects. Authorization metadata follows redirects only within the origin Atomic requested it from.
- Tokens refresh when expired or rejected, and signing out deletes the stored credentials first, then revokes them when the issuer supports RFC 7009.

Optional OAuth response fields that are empty or null count as absent, including `scope`, `refresh_token`, `id_token`, and `client_secret`. A refresh response with no new refresh token keeps the previous one. `expires_in: null` doesn't immediately expire an access token. Empty scope values fall through to the next scope source.

Old adapter credential files aren't imported. Sign in through `/mcp login <server>` or `atomic mcp login <server>` to authorize the native client.

## Use a provider login instead

A server can use a provider token instead of MCP OAuth:

```json
{
  "mcpServers": {
    "radius": {
      "url": "https://radius.example/mcp",
      "auth": { "provider": "radius" }
    }
  }
}
```

Run `/login radius`, then retry the MCP call. Atomic reads the current token for every request and doesn't copy it into MCP credential storage.

This setting is accepted only in global configuration and extension registrations, not project files or package manifests. HTTPS is required except on exact loopback hosts. Tokens go only to the server's configured origin; only same-origin `307` and `308` redirects are followed.

<a id="troubleshooting"></a>

## Troubleshoot OAuth errors

Use these checks when OAuth sign-in or token refresh fails:

- **Sign-in required:** run `/mcp login <server>` before unattended calls.
- **`Sign in to MCP server "NAME" again`:** the MCP server changed its authorization server, token endpoint, or protected resource, or an earlier Atomic version saved the sign-in without recording its issuer. Confirm you trust the named authorization server, then run `/mcp login <server>` or `atomic mcp login <server>`.
- **`Refusing to use OAuth endpoint`:** the authorization server uses HTTP on a non-loopback host. Ask the server's owner for HTTPS endpoints, or set `oauth.authServerMetadataUrl` to an HTTPS metadata document whose advertised endpoints also use HTTPS.
- **Dynamic registration unavailable:** obtain a client ID from the provider and configure `oauth.clientId`.
- **Redirect mismatch or callback port busy:** compare `callbackPort` and `callbackUrl` with the registered URI. Free its port or update the registration.
- **Browser can't reach Atomic:** paste the complete redirected URL into the waiting sign-in prompt.
- **Wrong authorization page:** check server metadata, then use `authServerMetadataUrl` only if you know the correct trusted document.
- **Issuer mismatch:** check the authorization server's metadata and callback behavior. Don't accept an unexpected issuer to bypass the failure.
- **Provider token missing or rejected:** run `/login <provider>` and retry.

For configuration, tool exposure, and connection diagnostics, see [MCP servers](https://docs.bastani.ai/mcp-servers).

## References

These specifications define the OAuth flows and checks described in this guide:

- [MCP authorization](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization)
- [Token revocation, RFC 7009](https://datatracker.ietf.org/doc/html/rfc7009)
- [PKCE, RFC 7636](https://datatracker.ietf.org/doc/html/rfc7636)
- [Dynamic client registration, RFC 7591](https://datatracker.ietf.org/doc/html/rfc7591)
- [Authorization server metadata, RFC 8414](https://datatracker.ietf.org/doc/html/rfc8414)
- [Authorization response issuer, RFC 9207](https://datatracker.ietf.org/doc/html/rfc9207)
- [OAuth 2.0 Security Best Current Practice, RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700)
- [Protected resource metadata, RFC 9728](https://datatracker.ietf.org/doc/html/rfc9728)
