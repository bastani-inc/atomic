---
title: "Override a built-in provider"
sidebarTitle: "Override a Provider"
description: "Route a built-in provider through a proxy or attach custom request headers from an extension while keeping its models."
---

Use this guide when you want an Atomic extension to send a built-in provider through a corporate proxy, or to compute endpoints dynamically. You can also attach custom headers, and keep its model catalog. For static overrides with no TypeScript code, configure [`~/.atomic/agent/models.json`](/models) instead.

## Before you begin

- Create an extension file under `~/.atomic/agent/extensions/EXTENSION_NAME/` or `.atomic/extensions/`, or prepare an inline SDK `extensionFactories` entry (see [Author extensions](/extensions/authoring)).

## Proxy or attach headers {#override-existing-provider}

To override a built-in provider while keeping all of its built-in models and authentication flows:

1. In your extension file, call `atomic.registerProvider()` inside an `async` factory. Give the ID of the built-in provider, and only the fields to override (`baseUrl`, `headers`, or both):

   ```typescript
   import type { ExtensionAPI } from "@bastani/atomic";

   export default async function (atomic: ExtensionAPI) {
     // Route all Anthropic requests through a proxy.
     await atomic.registerProvider("anthropic", {
       baseUrl: "https://PROXY_HOST",
     });

     // Add custom headers to OpenAI requests.
     await atomic.registerProvider("openai", {
       headers: {
         "X-Custom-Header": "HEADER_VALUE",
       },
     });

     // Override both baseUrl and headers on Google.
     await atomic.registerProvider("google", {
       baseUrl: "https://GATEWAY_HOST/google",
       headers: {
         // Supports $ENV_VAR, ${ENV_VAR}, !command, or literal values
         // ($$ for $, $! for leading !).
         "X-Corp-Auth": "$CORP_AUTH_TOKEN",
       },
     });
   }
   ```

   Replace the following:

   - `PROXY_HOST`: the hostname of your Anthropic proxy, for example `proxy.example.com`.
   - `HEADER_VALUE`: the header value to attach to OpenAI requests.
   - `GATEWAY_HOST`: the hostname of your Google gateway, for example `ai-gateway.example.com`.
   - `CORP_AUTH_TOKEN`: the environment variable name holding your corporate authentication token (keep the leading `$`).

2. Export any referenced environment variables (such as `CORP_AUTH_TOKEN`) and start Atomic.
3. Open `/model`, and select a model from the overridden provider. Send a prompt, and make sure that traffic reaches your proxy with the configured headers.

<Note>
Supplying a `models` array switches from an override to a full replacement across chat, image, classifier, and compactor models for that provider. To register custom models or another provider, see [Register a custom provider](/custom-provider/registration).
</Note>

## How overrides merge and revert

Provider overrides follow these runtime rules:

- **Header merging.** Extension `headers` merge over `models.json` `headers` and over provider authentication headers, with extension values winning on key collision. Header values support `$ENV_VAR`, `${ENV_VAR}`, `!command`, `$$`, and `$!` ([Value resolution](/models/reference#value-resolution)).
- **Incremental re-registration.** Calling `registerProvider("anthropic", { headers })` after `registerProvider("anthropic", { baseUrl })` keeps `baseUrl`, because defined fields merge over the previous registration.
- **Derived fast variants.** An override of `baseUrl` or `headers` on built-in `anthropic`, `anthropic-api`, `openai`, `openai-api`, `openai-codex`, or `xai` keeps derived `-fast` and eligible `-ultrafast` variants. This is true only when you do not replace `models`, and do not give a custom `streamSimple` handler for that API.
- **Reverting an override.** Call `await atomic.unregisterProvider("anthropic")` to remove the extension override and restore the built-in provider (along with any `models.json` configuration) immediately without running `/reload`.

## Next steps

<Columns cols={2}>
  <Card title="Register a custom provider" href="/custom-provider/registration">
    Register custom or dynamically discovered models, or add multi-account aliases.
  </Card>
  <Card title="Custom provider API reference" href="/custom-provider/api-reference">
    Inspect the complete `ProviderConfig` interface and merge rules.
  </Card>
</Columns>
