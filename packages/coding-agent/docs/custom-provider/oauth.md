---
title: "Add OAuth login to a provider"
sidebarTitle: "Add OAuth Login"
description: "Implement OAuth login callbacks, token refresh, rejected-login errors, and dynamic model catalog refresh."
---

Use this guide to add interactive browser sign-in, device-code flows, or manual token entry to a custom provider extension. Then you and your team can authenticate with `/login`. Atomic handles credential storage in `auth.json`, cross-session refresh locking, and automatic retries after token refresh.

## Before you begin

- Register a custom provider with `atomic.registerProvider()` (see [Register a custom provider](/custom-provider/registration)).
- Have your identity provider's OAuth or single sign-on (SSO) authorization and token-refresh endpoints ready.

## Implement OAuth login

To add OAuth sign-in to a custom provider:

1. Supply `name`, `login`, `refreshToken`, and `getApiKey` under `oauth`, alongside the provider's `models`:

   ```typescript
   import type { ExtensionAPI } from "@bastani/atomic";
   import type {
     OAuthCredentials,
     OAuthLoginCallbacks,
   } from "@bastani/atomic-ai";

   export default async function (atomic: ExtensionAPI) {
     await atomic.registerProvider("corporate-ai", {
       baseUrl: "https://API_HOST/v1",
       api: "openai-responses",
       models: [
         {
           id: "corp-chat-1",
           name: "Corporate Chat 1",
           reasoning: true,
           input: ["text", "image"],
           cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
           contextWindow: 200000,
           maxTokens: 16384,
         },
       ],
       oauth: {
         name: "Corporate AI (SSO)",

         async login(
           callbacks: OAuthLoginCallbacks,
           signal: AbortSignal,
         ): Promise<OAuthCredentials> {
           // Choose the interaction matching your identity provider:
           // 1. Browser-based OAuth redirect:
           callbacks.onAuth({ url: "https://SSO_HOST/authorize?..." });

           // 2. Or device authorization code flow:
           // callbacks.onDeviceCode({
           //   userCode: "ABCD-1234",
           //   verificationUri: "https://SSO_HOST/device",
           // });

           // 3. Prompt for a manual authorization code or token:
           const code = await callbacks.onPrompt({
             message: "Enter SSO code:",
           });

           // Forward `signal` so cancelling /login stops the network request.
           const tokens = await exchangeCodeForTokens(code, { signal });

           return {
             refresh: tokens.refreshToken,
             access: tokens.accessToken,
             expires: Date.now() + tokens.expiresIn * 1000,
           };
         },

         async refreshToken(
           credentials: OAuthCredentials,
           signal: AbortSignal,
         ): Promise<OAuthCredentials> {
           const tokens = await refreshAccessToken(
             credentials.refresh,
             { signal },
           );
           return {
             refresh: tokens.refreshToken ?? credentials.refresh,
             access: tokens.accessToken,
             expires: Date.now() + tokens.expiresIn * 1000,
           };
         },

         getApiKey(credentials: OAuthCredentials): string {
           return credentials.access;
         },

         // Optional: adjust chat models from the token.
         // Image, classifier, and compactor models pass through unchanged.
         modifyModels(models, credentials) {
           const region = decodeRegionFromToken(credentials.access);
           return models.map((model) => ({
             ...model,
             baseUrl: `https://${region}.API_HOST/v1`,
           }));
         },
       },
     });
   }
   ```

   Replace the following:

   - `API_HOST`: the hostname of your corporate model API, for example `ai.example.com`.
   - `SSO_HOST`: the hostname of your identity provider, for example `sso.example.com`.

   Implement `exchangeCodeForTokens()`, `refreshAccessToken()`, and `decodeRegionFromToken()` for your identity provider's endpoints.

2. Start Atomic and run `/login corporate-ai`.
3. Complete the sign-in flow, open `/model`, and select `corporate-ai/corp-chat-1` to confirm that credentials saved and requests succeed.

For full callback and credential definitions, see [`OAuthLoginCallbacks`](/custom-provider/api-reference#oauthlogincallbacks) and [`OAuthCredentials`](/custom-provider/api-reference#oauthcredentials).

<Note>
Shell [`atomic auth login`](/reference/cli#credential-commands) does not load extensions. Sign in to extension-registered providers inside an interactive session with `/login PROVIDER_ID`.
</Note>

## Refresh timing, callbacks, and lifecycle

For how extension OAuth interacts with `auth.json` and other credential sources, see [Token refresh](/providers#token-refresh) and [Credential resolution order](/providers/reference#resolution-order).

### Token refresh timing and locking

Atomic coordinates token refreshes across concurrent sessions with these budgets:

- **5-minute refresh window.** Atomic refreshes stored OAuth tokens whenever fewer than 5 minutes of validity remain.
- **Cross-session lock.** Concurrent sessions serialize refreshes under a credential lock held for up to 2 minutes.
- **Caller wait budgets.** Chat requests wait up to 15 seconds for pre-request authentication preparation; catalog refreshes wait up to 60 seconds.

<Warning>
Pass `signal` to your network call in `refreshToken()`, and do not add a shorter abort timeout of your own. Atomic never aborts `signal` on a caller wait timeout, because the upstream server can already have rotated the refresh token. Atomic still saves a late response. Normal exit waits a maximum of 3 seconds for it to finish.
</Warning>

### Callbacks, dialogs, and cancellation

Follow these rules when implementing interactive sign-in flows:

- **Use callbacks, never stdin or stdout.** Always prompt and notify callers through `callbacks`, because sign-in flows might run in an isolated background process.
- **Dialog customization.** Set `loginLabel` to customize the sign-in dialog title. Set `usesCallbackServer: true` when your sign-in flow listens on a local callback server and also accepts a pasted redirect URL as fallback.
- **Device-code confirmation.** In `/login`, pressing **Enter** on a device-code prompt opens the verification URL and copies `userCode` by default. Pass `openBrowserOnConfirm: false` or `copyCodeOnConfirm: false` in `onDeviceCode()` to disable either behavior.
- **Save and cancellation behavior.**
  - A successful sign-in saves credentials before it refreshes the model catalog. Catalog-refresh errors appear in `/model`, and do not roll back the saved sign-in.
  - `/logout` deletes stored credentials, and does not call `refreshModels()`.
  - `Escape` or `Ctrl+C` cancels quietly, and does not change prior credentials. `AbortError` or an aborted `signal` stays quiet.
  - Provider denials, timeouts, network failures, malformed responses, and storage errors appear in the UI.

  Later registrations override earlier ones with the same provider ID.

<Note>
**Native `Provider` registrations:** When you use `atomic.registerProvider(provider)` and not a config object, Atomic reads `provider.auth.oauth.usesCallbackServer`. With it, Atomic decides if it shows the manual redirect-URL fallback next to a local callback server. The built-in Anthropic, OpenAI, OpenAI Codex, and OpenRouter OAuth implementations already set this flag. Keep it when you wrap them. Set it to `false` for a replacement flow without a callback server. See [Native `Provider` registration](/custom-provider/api-reference#native-provider-registration).
</Note>

## Rejected logins

When your identity provider permanently rejects a stored refresh token (revoked access or expired sign-in), throw `OAuthRefreshRejectedError` from `refreshToken()`:

```typescript
import { OAuthRefreshRejectedError } from "@bastani/atomic";

async refreshToken(credentials, signal) {
  const response = await fetch("https://SSO_HOST/token", {
    method: "POST",
    body: refreshBody(credentials),
    signal,
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    if (response.status === 401 || body.error === "invalid_grant") {
      throw new OAuthRefreshRejectedError(
        `Corporate AI token refresh failed (${response.status})`,
        {
          status: response.status,
          code: body.error,
          description: body.error_description,
        },
        [credentials.refresh, credentials.access],
      );
    }
    throw new Error(`Token refresh failed (${response.status})`);
  }

  // Return refreshed credentials.
}
```

Replace the following:

- `SSO_HOST`: the hostname of your identity provider's token endpoint, for example `sso.example.com`.

Atomic first checks whether another session already saved a newer sign-in. If not, the request fails with a re-authentication prompt (wrapped for readability):

```text
OAuth refresh failed for corporate-ai: invalid_grant (Refresh token expired).
The provider rejected the stored login; run /login corporate-ai
to sign in again.
```

The message includes only the provider ID, error code (or `HTTP STATUS`), and safe description. Pass stored secrets as the third argument so Atomic strips any description that echoes a token, contains a URL, or exceeds length limits.

Atomic also recognizes rejected sign-ins thrown as ordinary errors, or wrapped in `cause`. They must have `HTTP 401`, or a standard rejection code: `invalid_grant`, `refresh_token_expired`, `refresh_token_reused`, or `refresh_token_invalidated`:

- Errors with `error` or `code` set to a rejected-login code (`error_description` supplies the description).
- Errors whose `body`, `data`, `response.data`, or `response.body` carries a rejected-login code in `error`, `error.code`, or `code` (object or JSON string).
- Errors with `status`, `statusCode`, `response.status`, or `response.statusCode` equal to `401`.
- Error messages containing one of the rejected-login codes.

Other failures report `OAuth refresh failed for PROVIDER_ID`, with the underlying error on `cause`. They do not ask you to sign in again. These failures are `HTTP 5xx`, network errors, or OAuth errors such as `invalid_client`, `invalid_request`, or `server_error`.

## Dynamic model catalog refresh

If a provider's available models change over time or depend on the signed-in account, implement `refreshModels(context)`. Atomic calls it during bounded asynchronous refreshes independently of sign-in completion:

```typescript
await atomic.registerProvider("corporate-ai", {
  baseUrl: "https://API_HOST/v1",
  api: "openai-responses",
  apiKey: "$CORPORATE_AI_KEY",
  models: cachedModels,
  async refreshModels({ allowNetwork, signal, force, credential }) {
    if (!allowNetwork) return cachedModels;
    return await fetchCorporateModels({ signal, force, credential });
  },
});
```

Replace the following:

- `API_HOST`: the hostname of your corporate model API, for example `ai.example.com`.
- `CORPORATE_AI_KEY`: the environment variable name holding your provider API key (keep the leading `$`).

Refresh behavior depends on how you registered the provider:

- **Config-object registration (`registerProvider(id, config)`):** Return `ProviderModelConfig[]` (chat, image, classifier, or compactor) to replace the registration's live models. When `allowNetwork` is `false` (offline or cache-only startup restore), return cached models without making network requests.
- **Native `Provider` registration (`registerProvider(provider)`):** Call `await context.publish({ persist, update })` to update `models-store.json` and provider-owned state, then expose the refreshed models from `getModels()` (or `getAllModels()` for mixed-operation providers).

The existing catalog remains selectable while a refresh runs. Each provider settles independently; if a refresh fails, times out, or encounters an aborted `signal`, Atomic keeps the previous list. See [`RefreshModelsContext`](/custom-provider/api-reference#refreshmodelscontext) for every field on `context`.

## Troubleshoot custom OAuth {#troubleshooting}

Use these checks when a custom OAuth flow does not behave as expected:

- **`atomic auth login` prints `Unknown provider "PROVIDER_ID".`:** Shell `atomic auth login` does not load extensions. Start an interactive session and sign in with `/login PROVIDER_ID`.
- **Refresh tokens rotate on the server but are not saved:** Remove any custom short timeout inside `refreshToken()` and pass Atomic's `signal` directly to `fetch()`.
- **Rejected refresh does not prompt for `/login`:** Throw `OAuthRefreshRejectedError` with the provider error code (`invalid_grant`, `refresh_token_expired`, `refresh_token_reused`, or `refresh_token_invalidated`) or `HTTP 401`.

## Next steps

<Columns cols={2}>
  <Card title="Implement streaming" href="/custom-provider/streaming">
    Build a custom `streamSimple` handler if your provider uses a non-standard streaming protocol.
  </Card>
  <Card title="Custom provider API reference" href="/custom-provider/api-reference">
    Find `OAuthLoginCallbacks`, `OAuthCredentials`, and `RefreshModelsContext`.
  </Card>
</Columns>
