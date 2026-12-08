### Breaking Changes

- Removed the deprecated `PI_ATTRIBUTION` from `@bastani/atomic-ai` and `@bastani/atomic-ai/utils/identity`. It was another name for `ATOMIC_ATTRIBUTION` ([#8036](https://github.com/bastani-inc/atomic/pull/8036)):
  ```typescript
  import { ATOMIC_ATTRIBUTION } from "@bastani/atomic-ai"; // was PI_ATTRIBUTION
  ```
- Removed `hasToolRedefinitions()` from `@bastani/atomic-ai` and `@bastani/atomic-ai/utils/transcript`. No transport needs it: Anthropic sends a redefined tool as an inline `tool_definition` block. `hasNonAdditiveToolChanges()` still tells whether a history removes or redeclares a tool ([#8036](https://github.com/bastani-inc/atomic/pull/8036)).
- Removed the `@bastani/atomic-ai/utils/sleep` module. Its `sleep(ms, signal)` was `sleepFor(ms, { signal })` from `@bastani/atomic-timers` ([#8036](https://github.com/bastani-inc/atomic/pull/8036)):
  ```typescript
  import { sleepFor } from "@bastani/atomic-timers";
  await sleepFor(1_000, { signal }); // was sleep(1_000, signal)
  ```
- Removed the `@bastani/atomic-ai/providers/azure-openai-responses` and `@bastani/atomic-ai/providers/azure-openai-responses.models` modules, which re-exported the Azure provider and catalogs under their old names. The `azure-openai-responses` provider id in settings, `auth.json` and `models.json` still resolves to `azure` ([#8036](https://github.com/bastani-inc/atomic/pull/8036)):
  ```typescript
  import { azureProvider } from "@bastani/atomic-ai/providers/azure"; // was azureOpenAIResponsesProvider
  import { AZURE_MODELS } from "@bastani/atomic-ai/providers/azure.models"; // was AZURE_OPENAI_RESPONSES_MODELS
  ```
- Removed `AiGatewayBindingGateway` and `AiGatewayUniversalRequestLike` from `@bastani/atomic-ai/api/cloudflare-gateway-binding`. They typed the Workers AI universal endpoint, which `createGatewayBindingFetch()` doesn't use; type the binding with `AiGatewayBinding` ([#8036](https://github.com/bastani-inc/atomic/pull/8036)).

### Changed

- `getModel`, `getModels`, `getProviders`, `getImageModel`, `getImageModels`, `getImageProviders` and the per-API stream functions (`streamAnthropic`, `streamSimpleOpenAIResponses` and the rest) in `@bastani/atomic-ai/compat` are no longer marked deprecated. They are pi-ai's names, and pi extensions that import `@mariozechner/pi-ai` or `@earendil-works/pi-ai` get them from this module ([#8036](https://github.com/bastani-inc/atomic/pull/8036)).
