---
title: "Override a built-in provider"
sidebarTitle: "Override a Provider"
description: "Route a built-in provider through a proxy or attach custom request headers from an extension while keeping its models."
---

Use this guide when you want an Atomic extension to route a built-in provider through a corporate proxy, compute endpoints dynamically, or attach custom headers without redefining its model catalog. For static overrides with no TypeScript code, configure [`~/.atomic/agent/models.json`](/models) instead.

## Before you begin

- An Atomic extension file under `~/.atomic/agent/extensions/EXTENSION_NAME/` or `.atomic/extensions/`, or an inline SDK `extensionFactories` entry. See [Author extensions](/extensions/authoring).

## Proxy or attach headers {#override-existing-provider}

Call `atomic.registerProvider()` inside an `async` extension factory with the built-in provider's ID and only the fields you want to override (`baseUrl`, `headers`, or both):

```typescript
import type { ExtensionAPI } from "@bastani/atomic";

export default async function (atomic: ExtensionAPI) {
  // Route all Anthropic requests through a proxy.
  await atomic.registerProvider("anthropic", {
    baseUrl: "https://proxy.example.com",
  });

  // Add custom headers to OpenAI requests.
  await atomic.registerProvider("openai", {
    headers: {
      "X-Custom-Header": "value",
    },
  });

  // Override both baseUrl and headers on Google.
  await atomic.registerProvider("google", {
    baseUrl: "https://ai-gateway.example.com/google",
    headers: {
      // Supports $ENV_VAR, ${ENV_VAR}, !command, or literal values ($$ for $, $! for leading !).
      "X-Corp-Auth": "$CORP_AUTH_TOKEN",
    },
  });
}
```

Replace the example URLs with your proxy endpoints and export `CORP_AUTH_TOKEN` before launching Atomic.

When you omit `models`, Atomic keeps every built-in model and existing authentication flow for that provider. Start Atomic, select a model from the overridden provider in `/model`, and send a prompt to confirm that traffic reaches your proxy.

<Note>
Supplying a `models` array switches from an override to a full replacement across chat, image, classifier, and compactor models for that provider. To register new models or a brand-new provider, see [Register a custom provider](/custom-provider/registration).
</Note>

## How overrides merge and revert

Provider overrides follow these runtime rules:

- **Header merging.** Extension `headers` merge over `models.json` `headers` and over provider authentication headers, with extension values winning on key collision. Header values support `$ENV_VAR`, `${ENV_VAR}`, `!command`, `$$`, and `$!` ([Value resolution](/models/reference#value-resolution)).
- **Incremental re-registration.** Calling `registerProvider("anthropic", { headers })` after `registerProvider("anthropic", { baseUrl })` keeps `baseUrl`, because defined fields merge over the previous registration.
- **Derived fast variants.** Overriding `baseUrl` or `headers` on built-in `anthropic`, `anthropic-api`, `openai`, `openai-api`, `openai-codex`, or `xai` preserves derived `-fast` (and eligible `-ultrafast`) variants as long as you don't replace `models` or supply a custom `streamSimple` handler for that API.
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
