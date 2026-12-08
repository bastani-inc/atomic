### Breaking Changes

- `@bastani/atomic-ai` and `@bastani/atomic-ai/utils/identity` no longer export `PI_ATTRIBUTION`. It was a second name for `ATOMIC_ATTRIBUTION` ([#8036](https://github.com/bastani-inc/atomic/pull/8036)):
  ```typescript
  import { ATOMIC_ATTRIBUTION } from "@bastani/atomic-ai"; // was PI_ATTRIBUTION
  ```
- `@bastani/atomic-ai` and `@bastani/atomic-ai/utils/transcript` no longer export `hasToolRedefinitions()`. No transport uses it, because Anthropic sends a changed tool as an inline `tool_definition` block. To find a history that removes or declares a tool again, use `hasNonAdditiveToolChanges()` ([#8036](https://github.com/bastani-inc/atomic/pull/8036)).
- The `@bastani/atomic-ai/utils/sleep` module is removed. Its `sleep(ms, signal)` function did the same work as `sleepFor(ms, { signal })` from `@bastani/atomic-timers` ([#8036](https://github.com/bastani-inc/atomic/pull/8036)):
  ```typescript
  import { sleepFor } from "@bastani/atomic-timers";
  await sleepFor(1_000, { signal }); // was sleep(1_000, signal)
  ```
- The `@bastani/atomic-ai/providers/azure-openai-responses` and `@bastani/atomic-ai/providers/azure-openai-responses.models` modules are removed. They exported the Azure provider and the Azure catalogs with old names. The `azure-openai-responses` provider ID in settings, `auth.json` and `models.json` continues to resolve to `azure` ([#8036](https://github.com/bastani-inc/atomic/pull/8036)):
  ```typescript
  import { azureProvider } from "@bastani/atomic-ai/providers/azure"; // was azureOpenAIResponsesProvider
  import { AZURE_MODELS } from "@bastani/atomic-ai/providers/azure.models"; // was AZURE_OPENAI_RESPONSES_MODELS
  ```
- `@bastani/atomic-ai/api/cloudflare-gateway-binding` no longer exports `AiGatewayBindingGateway` and `AiGatewayUniversalRequestLike`. These types described the Workers AI universal endpoint, and `createGatewayBindingFetch()` does not use that endpoint. Use `AiGatewayBinding` as the type of the binding ([#8036](https://github.com/bastani-inc/atomic/pull/8036)).

### Changed

- These names in `@bastani/atomic-ai/compat` are no longer deprecated: `getModel`, `getModels`, `getProviders`, `getImageModel`, `getImageModels` and `getImageProviders`. The stream functions for each API, such as `streamAnthropic`, are also no longer deprecated. They are the names of pi-ai. A pi extension that imports `@mariozechner/pi-ai` or `@earendil-works/pi-ai` gets these names from this module ([#8036](https://github.com/bastani-inc/atomic/pull/8036)).
