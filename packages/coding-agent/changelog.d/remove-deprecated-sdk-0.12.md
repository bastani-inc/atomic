### Breaking Changes

- The libSQL compatibility stubs left over from 0.10.11 are removed from `@bastani/atomic` and `@bastani/atomic/storage`: `LIBSQL_ADAPTER_PACKAGE`, `TEAM_PROFILE_ENV`, `TEAM_URL_ENV`, `TEAM_TOKEN_ENV`, `TEAM_TOKEN_FILE_ENV`, `TEAM_PREFIX_ENV`, `TEAM_PROFILE_SOURCE`, `TEAM_JOIN_COMMAND`, `SHARED_STORAGE_JOIN_HINT`, `teamProfileSelection()`, `joinTeam()`, `joinTeamWith()`, `leaveTeam()`, `leaveTeamWith()`, `assertTeamAdapterInstalled()` and `storageFingerprint()`. Every function among them only threw the `libsql-removed` error. To share sessions, select a PostgreSQL database: run `atomic storage join postgres://…`, or pass `createAgentSession({ storage })` a PostgreSQL selection. Setting `ATOMIC_PROFILE=ci` or a `libsql://` URL still fails with the `libsql-removed` error before any store opens (#PR):
  ```typescript
  import { POSTGRES_ADAPTER_PACKAGE } from "@bastani/atomic/storage"; // was LIBSQL_ADAPTER_PACKAGE
  ```
- `COMPACTOR_COMPRESSION_RATIO`, `COMPACTED_OUTPUT_MAX_TOKENS`, `COMPACTED_OUTPUT_MAX_TRIGGER_SHARE`, `COMPACTOR_LINE_WIDTH` and `compactedOutputTokenCap()` are removed from `@bastani/atomic`. Atomic stopped applying them in 0.10.x, so they described nothing. To cap a compactor's output, set `maxTokens` on the compactor model, or ask the endpoint for shorter output in its `compactionParams` (#PR).
- The RPC commands `set_background_compaction` and `set_background_compaction_threshold` are removed. Background compaction was removed earlier, and since then both commands did nothing and answered `success: true`. Now they get the usual `Unknown command` error, so a client that still sends them should stop (#PR):
  ```json
  {"type": "response", "command": "set_background_compaction", "success": false, "error": "Unknown command: set_background_compaction"}
  ```
- `AiGatewayBindingGateway` and `AiGatewayUniversalRequestLike` are removed from `@bastani/atomic`. They typed the Workers AI universal-endpoint surface, which `createGatewayBindingFetch()` stopped using; type the binding with `AiGatewayBinding` (#PR).
- The search tool's custom `operations` no longer take `readFile`. Search always ignored it: context lines come from the local search. Drop the field, and override the tool's `execute()` to search a remote system (#PR):
  ```typescript
  createSearchTool(cwd, { operations: { isDirectory: (path) => myBackend.isDirectory(path) } }); // no readFile
  ```
- `@bastani/atomic-ai` drops its deprecated names too: `PI_ATTRIBUTION` (use `ATOMIC_ATTRIBUTION`), `hasToolRedefinitions()`, the `@bastani/atomic-ai/utils/sleep` module (use `sleepFor(ms, { signal })` from `@bastani/atomic-timers`), and the `@bastani/atomic-ai/providers/azure-openai-responses` and `azure-openai-responses.models` modules (use `azureProvider` from `providers/azure`, and `AZURE_MODELS`, `AZURE_IMAGE_MODELS` and `AZURE_CLASSIFIER_MODELS` from `providers/azure.models`). pi-ai's global names (`getModel`, `getModels`, `getProviders`, the per-API stream functions such as `streamSimpleAnthropic`, and `getImageModel`) stay in `@bastani/atomic-ai/compat`, so pi extensions keep loading (#PR).
