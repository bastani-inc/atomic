---
title: "Provider reference"
sidebarTitle: "Providers"
description: "How Atomic resolves credentials across providers, maps terminal stop reasons, configures SDK login options, and surfaces provider errors."
---

This reference describes behavior shared across all model providers: credential precedence, SDK login options, normalized stop reasons, and cross-provider error handling. For sign-in walkthroughs, subscriptions, and provider-specific setup, see [Authentication](/getting-started/authentication), [Choose a model](/models/choose-a-model), and [Connect model providers](/providers).

## Credential resolution order {#resolution-order}

Atomic resolves credentials for every provider in the following order, from highest to lowest priority:

1. **CLI flag or SDK runtime override:** The [`--api-key`](/reference/cli#model-options) flag or an [SDK runtime API key override](/sdk/reference#api-keys-and-oauth).
2. **Stored credential in `auth.json`:** An API key or OAuth token saved in `~/.atomic/agent/auth.json` with `/login` or `atomic auth login` (falls back to legacy `~/.pi/agent/auth.json`).
3. **Provider configuration `apiKey`:** An `apiKey` supplied by an extension's [`registerProvider()`](/custom-provider) call, followed by `apiKey` in [`~/.atomic/agent/models.json`](/models).
4. **Environment variable or cloud identity:** The built-in [environment variable](/environment-variables#provider-credentials) of the provider, or ambient cloud credentials. Examples are `ANTHROPIC_API_KEY`, AWS profiles, and Identity and Access Management (IAM) roles. Other examples are IAM Roles for Service Accounts (IRSA), Google Application Default Credentials, or Anthropic Workload Identity Federation.

<Note>
Three precedence rules apply across providers:

- **An unset `$VAR` in `models.json` stops resolution.** You can set `"apiKey": "$UNSET_VAR"` on a built-in provider in `models.json` while `UNSET_VAR` is unset or empty. Then Atomic returns no credential. It does not fall back to the built-in environment variable of the provider.
- **Anthropic environment variable priority.** When no CLI flag, `auth.json` entry, or `models.json` `apiKey` is set for `anthropic`, Atomic checks `ANTHROPIC_AUTH_TOKEN`, then `ANTHROPIC_OAUTH_TOKEN`, then `ANTHROPIC_API_KEY`, then Anthropic Workload Identity Federation.
- **Amazon Bedrock bearer token exception.** For `amazon-bedrock`, a stored bearer token key in `auth.json` has the highest priority. If there is none, an ambient `AWS_BEARER_TOKEN_BEDROCK` environment variable has priority over an `AWS_PROFILE` stored in `auth.json`.
</Note>

## SDK login options {#sdk-login-options}

Applications calling [`@bastani/atomic-ai`](/libraries/ai) directly on a `Models` collection (returned by `createModels()` or `builtinModels()`) can pass an optional `LoginOptions` fourth argument to `models.login()`:

| Option | Type | Description |
| --- | --- | --- |
| `agentName` | `string` | Optional. The app name used for the OpenAI ChatGPT sign-in name hint and Codex login originator. Defaults to `"Atomic"` for ChatGPT sign-in. |
| `getDeviceId` | `() => string` | Optional. A callback returning a stable device UUID for the installation. |

For host session authentication helpers, see [SDK API keys and OAuth](/sdk/reference#api-keys-and-oauth).

## Stop reasons

Every provider reports why a response ended. Atomic normalizes raw provider stop reasons, such as `end_turn`, `MAX_TOKENS`, or `tool_calls`, onto a single set of values. As a result, sessions, retries, continuations, and extensions behave consistently across providers.

The following table lists every normalized stop reason:

| Stop reason | Description |
| --- | --- |
| `stop` | The model finished its reply normally. |
| `length` | Output hit the model's or request's token limit; Atomic might run an automatic continuation or compact-and-retry (see [When compaction runs](/compaction#when-compaction-runs)). |
| `toolUse` | The model requested one or more tool calls to run before continuing. |
| `error` | The provider returned an error, safety refusal, or unrecognized terminal stop reason. |
| `aborted` | You or the caller canceled the request before completion. |
| `deferred` | The request was handed off to an asynchronous batch API. |
| `pending` | In-progress state on a streaming partial message before a terminal reason arrives. |

An unrecognized terminal stop reason becomes a provider `error` naming the raw value instead of an ordinary `stop`. This surfaces unhandled truncation or safety signals rather than letting a turn appear complete. Safety and refusal responses keep their raw reason (for example, `Provider stopped with: SAFETY`). A completed turn cannot remain `pending`, so a stream that ends without a terminal reason becomes an error.

For custom streaming providers, see [Implement provider streaming](/custom-provider/streaming#stop-reasons).

## Provider errors

Across all providers, transient HTTP and stream failures follow your [`retry` settings](/settings#retry) and then [`fallbackModels`](/settings#fallbackmodels), while context-overflow errors trigger [compaction](/compaction) and retry the turn once. Authentication failures, unavailable models, and incompatible requests skip same-model retries and fall back to the next configured model immediately.

<Accordion title="GitHub Copilot typed error classes and SDK helpers">
For GitHub Copilot requests, Atomic classifies failures into `GitHubCopilotError` subclasses. Each error carries `code`, `retryable`, `hint`, `modelId`, `api`, `status`, `providerCode`, `requestId`, `detail`, and `cause`:

- `GitHubCopilotModelUnavailableError`
- `GitHubCopilotRateLimitError`
- `GitHubCopilotQuotaExhaustedError`
- `GitHubCopilotContentFilterError`
- `GitHubCopilotPromptTooLargeError`
- `GitHubCopilotInvalidRequestError`
- `GitHubCopilotAuthenticationError`
- `GitHubCopilotServiceUnavailableError`
- `GitHubCopilotStreamEndedEarlyError`
- `GitHubCopilotEmptyResponseError`
- `GitHubCopilotUnrecognizedResponseError`

The following SDK helpers inspect, classify, and serialize these errors (exported from `@bastani/atomic` and `@bastani/atomic-ai` unless noted):

- `getGitHubCopilotError()`: Gets the latest valid typed `GitHubCopilotError` recorded in an assistant message's `diagnostics`, or returns `undefined`.
- `findGitHubCopilotError()`: Gets the first `GitHubCopilotError` in an error's cause chain, or returns `undefined`.
- `classifyGitHubCopilotFailure()`: Classifies a raw Copilot failure into the matching `GitHubCopilotError` subclass, or returns `undefined` when the failure never reached Copilot.
- `describeGitHubCopilotModel()`: Gets capability metadata for a GitHub Copilot `Model`, or returns `undefined`.
- `serializeGitHubCopilotError()` / `deserializeGitHubCopilotError()`: Serializes a `GitHubCopilotError` to a JSON-safe object and reconstructs it (`deserializeGitHubCopilotError()` returns `undefined` for any value that is not a valid serialized `GitHubCopilotError`).
- `isGitHubCopilotError()` / `isRetryableGitHubCopilotError()` / `isGitHubCopilot*Error()`: Checks whether an error matches the base class, is retryable, or matches a specific subclass. Returns `true` if the error matches; `false` otherwise.
- `GITHUB_COPILOT_ERROR_DIAGNOSTIC` (from `@bastani/atomic` and `@bastani/atomic-ai`) and `GITHUB_COPILOT_INFERRED_STOP_REASON_DIAGNOSTIC` (from `@bastani/atomic-ai`): Diagnostic entry type constants recorded on assistant messages.
</Accordion>

### Account model list errors

Atomic can fail to save the model list of a GitHub Copilot account on this machine. Then `session.prompt()` rejects before the turn starts, with an `Error` whose `code` is `account_model_list_unreadable`. A direct `ModelRuntime` request for one of the built-in models of the provider ends with `stopReason: "error"` and the same message. When Atomic cannot fetch the list and no model was chosen, `session.prompt()` rejects with `code` `account_model_list_unfetched`. Each message names the cause and the fix; see [Troubleshooting](/models/choose-a-model#troubleshooting).
