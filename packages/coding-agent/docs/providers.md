---
title: "Connect model providers"
sidebarTitle: "Connect Providers"
description: "Sign in with subscriptions, store API keys, verify credentials, and configure cloud, local, and specialized model providers."
---

Use this guide to sign in to subscription providers, save API keys, configure cloud and specialized providers, and verify credentials before you start a session. Atomic saves credentials in `~/.atomic/agent/auth.json`, or reads them from environment variables. It caches refreshed model catalogs in `~/.atomic/agent/models-store.json` for offline use.

- For a quick first walkthrough, see [Authenticate a provider](/getting-started/authentication).
- For daily model changes, scopes, and fallbacks, see [Choose a model](/models/choose-a-model).
- For credential precedence, stop reasons, and GitHub Copilot error classes, see [Provider reference](/providers/reference).

## Before you begin

- Install Atomic. See [Installation](/getting-started/installation).
- Get an active subscription account, API key, or cloud identity for the provider that you want to connect.

## Subscriptions

To connect a subscription or an account that you have, use `/login` in Atomic, or `atomic auth login` from your shell.

<Steps>
  <Step title="Start sign-in">
    1. In an interactive session, run `/login`.
    2. Select **Use a subscription**. For OAuth that is not a subscription, such as OpenRouter, select **Use an account**.
    3. Select a provider.

    To go directly to a provider, run `/login PROVIDER_ID`, for example `/login openrouter` or `/login kimi-coding`.
  </Step>
  <Step title="Complete browser or device-code sign-in">
    Do the steps in the browser, or enter the device code that Atomic shows. A browser can be unable to connect to localhost, for example over SSH or on a remote host. Then paste the final redirect URL or the authorization code into Atomic. You can also run `atomic auth login PROVIDER_ID --no-browser` from your shell.
  </Step>
  <Step title="Confirm your session is ready">
    Run `/model`, and select a model from that provider. You can also run `atomic auth check --provider PROVIDER_ID` from your terminal. Make sure that it shows `ready`.
  </Step>
</Steps>

These providers support interactive subscription or account sign-in:

- OpenRouter *(account OAuth)*
- OpenAI (Sign in with ChatGPT)
- ChatGPT Plus/Pro (Codex)
- Claude Pro/Max
- GitHub Copilot
- Kimi Code
- Meta (Muse subscription)
- xAI (Grok/X subscription)

OpenRouter is the preferred partner of Atomic. It is first in `/login`, `/logout`, and their tab completions, with the mark `✦`. All other providers follow in alphabetical order. Some providers offer account sign-in and an API key. For them, Atomic asks you to select **Use a subscription** (or **Use an account**) or **Use an API key**.

After you sign in, run `/usage` to see how much of each subscription you used. See [Check subscription usage](/guides/subscription-usage).

To sign in from the shell without a session, run `atomic auth login PROVIDER_ID`. For a device-code flow or a flow without a browser, such as over SSH, add `--no-browser`. To save an API key and not show it, add `--api-key`. See [Credential commands](/reference/cli#credential-commands).

Sign-in and sign-out obey these rules:

- **Browser callback sign-in (OpenRouter, Claude, OpenAI, ChatGPT Codex, and compatible extension providers):** Opens a browser sign-in page, and waits on a local callback port. On remote or headless machines, the browser can be unable to connect to localhost. Then paste the final redirect URL or the authorization code into the prompt.
- **Device-code sign-in (Kimi Code, GitHub Copilot, Meta, xAI, the device-code option of OpenAI Codex, and compatible extension providers):** Shows the verification URL and the code. It does not open a browser automatically. To open the URL and copy the code, press **Enter**. You can also open the URL manually and enter the code.
- **Cancellation and errors:** `Esc` or `Ctrl+C` cancels a sign-in that is in progress, with no message. Credentials and catalogs that you saved before do not change. Provider denials, expired device codes, timeouts, network errors, and storage errors stay visible.
- **Sign out:** To remove stored credentials from `~/.atomic/agent/auth.json` and the legacy `~/.pi/agent/auth.json`, run `/logout [PROVIDER_ID]`, or `atomic auth logout PROVIDER_ID` from the shell. Atomic cannot clear environment variables, CLI flags, or `models.json` keys. If one of them still authenticates the provider, the sign-out notice names it.

Built-in OAuth and OAuth from extensions work in interactive and non-interactive sessions. Sign-in is complete after Atomic saves the credentials. The catalog refresh runs separately, in the background.

### Token refresh

When OAuth providers save tokens, they subtract a short expiry buffer of three to five minutes. Atomic refreshes a stored OAuth token when less than **5 minutes** of validity remain. As a result, long turns do not start with a token that is near its expiry. Atomic does not change tokens outside that window.

Sessions that share `auth.json` at the same time, also subagents, refresh tokens under a shared lock. They hold the lock for a maximum of **2 minutes**, and they do not rotate the same credential independently.

- Before a chat request, Atomic waits a maximum of **15 seconds** to prepare authentication. Catalog refreshes wait a maximum of **60 seconds**.
- If a refresh times out, the token exchange continues, and it saves its result when it is complete. Try the request again. Do not sign in again.

When Atomic exits normally, it waits a maximum of **3 seconds** until an in-progress token exchange is saved. A normal exit is an interactive quit, `SIGTERM`, the end of an `atomic -p` run, or the end of an `atomic auth` command. If Atomic crashes, or something stops it forcefully during a refresh, run `/login PROVIDER_ID` again.

Running sessions get the `auth.json` updates from another Atomic window, from `atomic auth`, or from the refresh of a different process. They do not have to restart. A chat request can fail with `HTTP 401` or a revoked-token error before a response arrives. Then Atomic reads the credentials again. If the effective credential changed, Atomic tries the request again one time. If not, it names the provider and asks you to run `/login PROVIDER_ID`.

### OpenAI API or ChatGPT sign-in

Run `/login openai`. Then select **Use a subscription** (Sign in with ChatGPT) or **Use an API key**. ChatGPT sign-in authenticates the `openai` provider against the Responses API of OpenAI. It is not the same as `/login openai-codex`, which uses the Codex endpoint.

Complete the browser callback. On a remote machine, your browser can be unable to connect to `127.0.0.1:1455`. Then paste the final address-bar URL, with `code`, `state`, and `client_id`, into Atomic. On first use, Atomic creates a global device identity. Project settings do not override it. A saved sign-in does not verify model entitlement or quota.

For SDK-level `models.login()` options such as `agentName`, see [SDK login options](/providers/reference#sdk-login-options) and [SDK API keys and OAuth](/sdk/reference#api-keys-and-oauth).

### Subscription and API key at the same time

`openai` and `anthropic` each keep one credential. As a result, a subscription sign-in replaces a stored API key. To use both at the same time, configure the providers `openai-api` and `anthropic-api`, which use only API keys.

- They have the same chat models and endpoints as `openai` and `anthropic`.
- They read `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, unless you save a key with `/login openai-api` or `/login anthropic-api`.
- They never offer subscription sign-in. `anthropic-api` ignores `ANTHROPIC_OAUTH_TOKEN` and `ANTHROPIC_AUTH_TOKEN`.

For example, sign in with ChatGPT in `openai` for interactive chat. Then pin a subagent to `openai-api/gpt-6.2-sol`, so that its usage bills your API key.

Two specialized OpenAI providers also skip ChatGPT sign-in. They resolve keys in this order: `openai-api`, the `openai` API key, then `OPENAI_API_KEY`:

- **OpenAI Decisions (`openai-decisions`):** Gives `openai-decisions/gpt-6-luna` for structured classification. See [Use classifier models](/models#use-classifier-models).
- **OpenAI Images (`openai-images`):** Gives GPT Image 1 through GPT Image 2.6. GPT Image 2.6 can also make SVG and animated GIF images. See [Use image models](/models#use-image-models). If you signed in only with ChatGPT, save a key with `/login openai-api` or set `OPENAI_API_KEY` to enable image generation.

### OpenAI Codex

OpenAI Codex connects your ChatGPT Plus or Pro subscription to Atomic:

- OpenAI officially endorses it: [Codex for OSS](https://developers.openai.com/community/codex-for-oss).
- It supports browser callback sign-in and a device-code flow (`--no-browser`).

Codex can report a token that is not valid or that is revoked, when no newer sign-in exists. Then do these steps:

1. Run `/logout`, and select **OpenAI ChatGPT Plus/Pro**.
2. Run `/login` again.
3. Try the request again.

Atomic shows these steps with the error. It never deletes stored credentials automatically.

For Codex requests, `models.json` headers or SDK headers for one request can override `originator` and `User-Agent`. Atomic continues to supply the bearer token and the ChatGPT account ID.

To compare GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Astra, GPT-6.1 Sol, and GPT-6.1 Terra, see [OpenAI built-in models](/models/reference#openai-built-in-models). GPT-6 Sol and GPT-6 Luna are also available as `openai/gpt-6-sol`, `openai/gpt-6-luna`, `openai-codex/gpt-6-sol`, and `openai-codex/gpt-6-luna`. Provider aliases that extensions register use their own authentication method.

#### Fast and Ultrafast tiers

Atomic offers Fast and Ultrafast variants only for the models that have them in the Codex catalog or in the published API prices of OpenAI:

- **Fast (`service_tier: priority`):** All Codex models except GPT-6.1 Terra, and the `openai/*` models on the [Fast pricing](https://developers.openai.com/api/docs/pricing) tab of OpenAI. An example is `openai-codex/gpt-6.2-sol-fast:high`. GPT-6.3 Astra has Fast (`gpt-6.3-astra-fast`) but no Ultrafast. Models such as `openai/gpt-5-nano` and `openai/gpt-5-pro` have no `-fast` variant.
- **Ultrafast (`service_tier: "ultrafast"`):** GPT-6.2 Astra, GPT-6.2 Sol, GPT-6 Astra, and GPT-6.1 Sol (`gpt-6.2-astra-ultrafast`, `gpt-6.2-sol-ultrafast`, `gpt-6-astra-ultrafast`, `gpt-6.1-sol-ultrafast` in `openai/`, `openai-api/`, and `openai-codex/`). Also the limited-preview `gpt-5.6-sol-ultrafast` in `openai/` and `openai-api/`.

Ultrafast needs an applicable plan:

- With ChatGPT sign-in: Pro $500, or an applicable Enterprise or Edu workspace. For GPT-6.2 Sol, Pro $200 is sufficient.
- With an API key: it is available at low default rate limits.

Know these request and billing rules:

- OpenAI or Codex can refuse a Fast or Ultrafast tier, for example with `400 Invalid service_tier argument`. Then Atomic tries again one time at the default tier, and it shows a warning that the request ran at the default tier.
- With an API key, Atomic shows a warning if OpenAI reports a slower tier than the request asked for. With ChatGPT sign-in, it does not show a warning, because the ChatGPT service reports `default` also when it serves Fast or Ultrafast.
- Atomic does not send tiers that the model does not offer. As a result, requests run at standard processing and do not fail. `flex` always goes to the provider. An explicit `default` removes the tier on Codex, and sends `default` on the OpenAI API.
- Atomic prices usage at the tier that served the request, with the published rates of OpenAI for each model. Fast is usually 2x Standard. GPT-5.5 is 2.5x, and GPT-4o is 1.7x. For Ultrafast rates, see [OpenAI built-in models](/models/reference#openai-built-in-models). With ChatGPT sign-in, [Codex](https://developers.openai.com/codex/speed) counts Fast against the included limits at 2.5x, and Astra Ultrafast at 8x. It bills purchased credits at 2x and 6x.

### Claude Pro/Max

Anthropic subscription authentication works with Claude Pro/Max accounts. Usage from a third-party client comes from [extra usage](https://claude.ai/settings/usage). Anthropic bills it for each token. Your Claude plan limits do not apply.

Run `/login anthropic`, and select **Use a subscription**.

- **Browser login (default)** uses a local callback on port `53692`. If that port is not free, it uses a free port. You can also paste a redirect URL.
- When your browser runs on a different machine, select **Copy code login (headless)**. Then paste the `code#state` value that Atomic shows into Atomic.

When you configure Anthropic with environment variables instead of `/login`, Atomic examines credentials in the following order. Empty variables count as unset. Do not set `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` together by accident:

1. Stored `auth.json` credential (subscription or saved API key)
2. `ANTHROPIC_AUTH_TOKEN`: a bearer token from a gateway. Atomic sends it as `Authorization: Bearer ...`, and it does not make an `x-api-key` from it.
3. `ANTHROPIC_OAUTH_TOKEN`
4. `ANTHROPIC_API_KEY`
5. [Anthropic workload identity federation](#anthropic-workload-identity-federation)

The Anthropic catalog includes these models:

- Claude Opus 5.6 (`anthropic/claude-opus-5-6`): $4 input and $20 output for each million tokens, 1M context, and 128K maximum output. Anthropic requires 30-day data retention for it unless your organization is eligible for zero data retention.
- Claude Sonnet 5.6 (`anthropic/claude-sonnet-5-6`): $2 input and $10 output for each million tokens, 1M context, and 128K maximum output.
- Claude Opus 5.5 (`anthropic/claude-opus-5-5`, the default).
- Claude Sonnet 5.5 (`anthropic/claude-sonnet-5-5`).
- Claude Haiku 5.5 (`anthropic/claude-haiku-5-5`).
- Claude Opus 5 (`anthropic/claude-opus-5`).
- Claude Fable 5.2 (`anthropic/claude-fable-5-2`): $8 input and $40 output for each million tokens, 1M context, and 128K maximum output.

Fable 5.1 and Fable 5.2 support effort for each message and system messages in the middle of a conversation. They limit the server-side fallback to Claude Opus 5.

On supported models that connect directly to Anthropic, Atomic shows progress updates before tool calls. It does not request reasoning summaries. You do not have to change the setup. For the supported models, and for how to use reasoning summaries again, see [Claude progress updates and reasoning summaries](/settings#claude-progress-updates-and-reasoning-summaries).

### GitHub Copilot

Connect GitHub Copilot with OAuth or a personal access token:

- Run `/login github-copilot`. For `github.com`, press **Enter**. For GitHub Enterprise Server, enter your domain.
- Personal access tokens also work. Save one with `/login github-copilot` (**Use an API key**), or export `COPILOT_GITHUB_TOKEN`. A stored key has priority.
- If Copilot returns `"model not supported"`, enable the model in VS Code, in the model selector of Copilot Chat. Then run `/login` or `atomic update --models`.

Copilot serves models from many vendors. Examples are OpenAI GPT-6 (`gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`), Gemini 3.8 and 4, Kimi K3, Grok 4.5–4.7, and Claude. Copilot also serves the additional chat models that your account lists on its `/models` endpoint. Atomic refreshes the model list of your account at interactive startup, in `/model`, and with `atomic update --models`. It caches the list in `models-store.json` for offline runs and `atomic -p` runs.

Models that Atomic finds on your account obey these rules:

- They keep their IDs.
- They get the limits, vision settings, and reasoning efforts that your account reports. You can change them with `modelOverrides`.
- By default, they do not use 24-hour prompt-cache retention.
- They never overwrite built-in entries.
- Atomic skips models that a policy disables, or that do not support tool calls.

Copilot fast models show only when your account offers them.

#### Which models are shown

Atomic reads the `/models` list of your account with an OAuth sign-in or a saved API key. After that, it hides the built-in Copilot models that are not in that list. It hides them in `/model`, `--list-models`, [scoped models](/settings#enabledmodels), and model cycling. Each saved credential and each [extension provider alias](/custom-provider/registration) has its own filter list. As a result, accounts never mix models.

Atomic can have no list from your account, or a read of the list can fail. For the errors, see [Troubleshooting](/models/choose-a-model#troubleshooting). Atomic does these actions in each case:

- Before the first read of the list, for example on an offline first start, the full built-in catalog and the cached models stay visible.
- If Copilot refuses the token (`HTTP 400`, `401`, `403`, or `404`), the lists saved earlier do not change, and Atomic hides nothing.
- Atomic can be unable to get the list, for example with `HTTP 503` or no network. Then a list saved earlier continues to decide.
  - Without a saved list, you can still select the built-in models, but Atomic does not select one itself.
  - A turn without a selected model stops and asks you to select one.
  - If Copilot refuses a model that you selected, the error names the list that Atomic could not read as the probable cause.
- Atomic can be unable to save the list on your machine, for example with `EPERM` on a folder. Then a list saved earlier continues to decide. Without a saved list, Atomic offers none of the built-in models of Copilot. When a turn uses one of them, it stops with an error. The error names the file or folder, the operating system error, and the correction.
- Atomic never keeps a failed read. Your next message, `/model`, and `atomic --list-models` read the list again. The first successful read restores the models of your account, with no restart.
- Atomic never hides models that `models.json` defines.
- Tokens that come only from `COPILOT_GITHUB_TOKEN`, `--api-key`, environment-variable references, or shell commands have no saved filter lists. To enable filtering for each account, save the token with `/login github-copilot` (**Use an API key**).

#### Model families

Built-in entries use the API that the Atomic catalog declares. For models that Atomic finds on your account, it automatically selects the highest-priority endpoint that it supports from the list of your account. The order is Messages, Responses, then Chat Completions.

The following table shows the bundled model families from different vendors on GitHub Copilot:

| Family | Bundled models | API | Thinking levels | Reasoning on next turn | Context / max output |
| --- | --- | --- | --- | --- | --- |
| Gemini | `gemini-3.8-flash`, `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-neon` | Chat Completions | `low`, `medium`, `high` (`gemini-4-hydrogen` and `gemini-4-neon` add `xhigh`) | Opaque reasoning token replayed to the same model | 1,000,000 / 64,000; 1,048,576 / 65,536 for Gemini 4 |
| Kimi | `kimi-k3` | Chat Completions | `low`, `high`, `max` | Readable reasoning replayed to the same model | 1,048,576 / 1,048,576 |
| Grok | `grok-4.5`, `grok-4.6`, `grok-4.7` | Responses | `low`, `medium`, `high` (`4.6` and `4.7` add `xhigh`) | Encrypted reasoning item replayed to the same model | 500,000 / 128,000 |
| Discovered | Any chat model your account advertises | Messages, Responses, or Chat Completions | Account-advertised reasoning efforts | Matches the selected API | Account-advertised limits |

All built-in entries in the preceding table obey these rules:

- They accept images. Models that Atomic finds on your account read vision flags and image limits from the list of your account.
- They support parallel tool calls and strict tool schemas when the model offers them.
- They count reasoning tokens toward output tokens.
- They compact when the provider refuses a prompt that is smaller than the nominal context window.
- They try empty responses again.

#### Errors

Atomic puts each failed Copilot request into one of 11 typed error classes. As a result, [retries](/settings#retry) and [model fallback](/settings#fallbackmodels) use the cause of the failure, not the message text:

- **Immediate fallback (no retry):** unavailable model, exhausted quota, request that is not valid, or authentication failure.
- **Retry, then fallback:** rate limit (obeys `Retry-After`), service unavailable (`408`, `5xx`, or `529`), cut stream, empty response, or response that Atomic does not recognize.
- **Compaction (no fallback):** the prompt is larger than the prompt-token limit of the model, or `HTTP 413`.
- **Content filter:** tries again or uses a fallback, as `retry.fallbackOnContentFilter` sets.

For SDK error inspection helpers, see [Provider errors](/providers/reference#provider-errors).

#### Streams cut after a long attempt

A `stream-ended-early` error reports the Copilot request ID (`x-request-id`), the duration of the attempt, and if response content arrived before the cut. The following example shows such an error. It is wrapped, so that it is easy to read:

```text
GitHub Copilot response stream ended early: claude-opus-5.5
(stream-ended-early). Attempt ran 312.4 s, response started,
request ID 8f2a1c90-4d3e-4b71-a21c-6e9d5b104a3f. If the stream
keeps ending early, split the work into smaller steps, lower the
thinking effort, or add a fallback model with the fallbackModels
setting.
```

When a stream stops during long thinking or a large tool call, the retry frequently fails at the same point. An attempt that ran **5 minutes or more** before it stopped is a long attempt:

- After a long cut, Atomic tries again on the same model a maximum of one more time. Shorter cuts keep the usual [`retry.maxRetries`](/settings#retry) budget.
- After a second long cut in sequence, Atomic stops the retries on that model. It goes to [`fallbackModels`](/settings#fallbackmodels), or it ends with the error. `fallbackModels` can include the same model at a lower effort, such as `github-copilot/claude-opus-5.5:medium`.
- Atomic never replays partial output from a cut stream. Each retry starts the turn again.

#### Responses that end without a finish reason

Sometimes Copilot closes a Chat Completions stream correctly, but without a finish reason. This occurs frequently on Gemini models. A stream that stops abnormally never sends `data: [DONE]`. For this reason, Atomic uses `[DONE]` to tell a normal completion from a cut stream:

- Complete tool calls end as `toolUse`.
- Text ends as `stop`.
- Empty responses fail as `empty-response`, and Atomic tries again.
- Incomplete tool calls, or streams that end without `[DONE]`, fail as `stream-ended-early`.

When Atomic infers the stop reason, the raw provider stop reason stays unset. An inferred stop-reason diagnostic shows in `/debug` and in session exports.

#### Endpoint routing for personal access tokens

OAuth sign-ins get their Copilot host from the token exchange of GitHub. Personal access tokens are saved with `/login` as an API key, or set in `COPILOT_GITHUB_TOKEN`. They resolve their host in this order:

1. `COPILOT_API_TARGET`, then `GITHUB_COPILOT_BASE_URL` (an explicit host or a full URL).
2. The `proxy-ep=` segment in the token.
3. `GITHUB_SERVER_URL`. `TENANT.ghe.com` goes to `copilot-api.TENANT.ghe.com`. Other hosts that are not `github.com` go to `https://api.enterprise.githubcopilot.com`.
4. `https://api.githubcopilot.com` (the public routing hub).

A `models.json` `baseUrl` for `github-copilot` overrides all of the preceding rules. Raw tokens (`github_pat_`, `ghp_`, `gho_`, `ghu_`) send `Copilot-Integration-Id: copilot-developer-cli`, unless the headers override it, for example with `vscode-chat`. Business and enterprise tokens that go to the individual host return `421 Misdirected Request`. To correct this, set `COPILOT_API_TARGET` to the Copilot host of your organization.

### xAI (Grok/X subscription)

Run `/login xai`. Then, to start the device-code sign-in flow, select **Use a subscription**. `XAI_API_KEY` stays available through **Use an API key**.

By default, xAI sessions use `grok-4.7`. `xai/grok-4.7-fast` and the other `xai/*-fast` models request xAI Priority Processing. xAI bills it at two times the standard token rates. This applies only when the response confirms priority processing. If xAI uses default processing, it bills at standard rates.

### Meta (Muse subscription)

Run `/login meta`. Then, to start the device authorization flow, select **Use a subscription**. The sign-in makes a Model API key that refreshes automatically approximately one time each day. `META_API_KEY` stays available through **Use an API key**.

### OpenRouter

Authenticate with `/login openrouter` (**Use an account** or **Use an API key**), or with `OPENROUTER_API_KEY`.

With a configured key, Atomic queries the `/models/user` endpoint of OpenRouter. It lists only the chat models that the key can use, with the context window, maximum output, and prices of your key. Atomic does not filter image models and classifier models. Atomic caches this list for offline runs, `atomic -p` runs, and remote procedure call (RPC) runs. Saved sessions still restore models that the current key does not include.

To use a regional endpoint, override `baseUrl` in [`models.json`](/models/reference#overriding-built-in-providers):

```json
{
  "providers": {
    "openrouter": { "baseUrl": "https://us.openrouter.ai/api/v1" }
  }
}
```

If `/models/user` refuses the key, or does not exist on a custom proxy URL, Atomic lists all OpenRouter models.

## Fast models

Fast inference is a model ID that you can select. It is not a setting.

- Some providers enable fast mode through a request parameter: `service_tier` for OpenAI and xAI, and `speed` for Anthropic. For them, Atomic makes a `MODEL_ID-fast` variant, and an applicable `MODEL_ID-ultrafast` variant. The variant sends the base model ID with that tier parameter.
- Some providers publish fast models with their own IDs, such as GitHub Copilot. For them, Atomic shows those exact IDs, and it does not make variants.

Fast models show next to their usual versions in `/model` and `atomic --list-models`. They work with thinking suffixes, such as `anthropic/claude-opus-5-fast:high`.

The following table shows all provider paths that make fast variants:

| Provider path | Derived variants | Request tier and billing |
| --- | --- | --- |
| **OpenAI and Codex** (`openai`, `openai-api`, `openai-codex`) | Applicable `-fast` and `-ultrafast` models. See [Fast and Ultrafast tiers](#fast-and-ultrafast-tiers). | `service_tier: priority` or `service_tier: "ultrafast"` |
| **xAI** (`xai`) | Each Grok model gets a `-fast` variant, such as `xai/grok-4.7-fast`. | xAI [Priority Processing](https://docs.x.ai/developers/advanced-api-usage/priority-processing) (`service_tier: priority`, 2x when confirmed) |
| **Anthropic** (`anthropic`, `anthropic-api`) | `claude-opus-5-5-fast`, `claude-opus-5-fast`, `claude-opus-4-8-fast` | [Anthropic fast mode](https://platform.claude.com/docs/en/build-with-claude/fast-mode) (`speed: "fast"`). A maximum of 2.5x throughput at 2x standard rates. `HTTP 429` retries as usual, and does not go to a lower tier. A change between fast and normal makes the prompt cache unusable. |

Know these fast-variant rules:

- **Applicable providers and proxies:** These providers never get `-fast` variants:
  - Custom provider IDs, also proxy providers that are registered with a custom name.
  - Azure, Bedrock, Vertex, OpenRouter, and Vercel AI Gateway.
  - Generic OpenAI-compatible or Anthropic-compatible providers.
  - Providers with a custom extension `streamSimple` handler.

  If you override only `baseUrl` on the built-in `openai`, `openai-api`, `openai-codex`, `anthropic`, `anthropic-api`, or `xai`, they keep their variants.
- **Canonical IDs and collisions:** Atomic saves and shows the `-fast` or `-ultrafast` ID in sessions, usage, fallbacks, and subagents. A name suffix alone never selects fast routing. If a provider, `models.json`, or an extension defines that exact ID, your definition has priority, and Atomic shows a warning about the collision at startup. IDs that a provider owns stay usual catalog IDs with their own rates. Examples are `openai/gpt-6-astra-fast` of Vercel AI Gateway, or `openai/gpt-6-astra-pro` of OpenRouter.
- **Extension hooks:** A fast variant locks its upstream model ID and its tier field (`service_tier` or `speed`). Extension request hooks (`before_provider_request`, see [Extension events](/extensions/events)) can edit other fields. If a hook changes a locked field, or returns a value that is not an object, the request fails.
- **Subagents:** Select fast variants for subagents carefully. Parallel runs multiply the token usage at priority rates.

## API keys

Configure pay-per-token API keys through environment variables or `~/.atomic/agent/auth.json`.

### Environment variables or auth file

To save a key in `~/.atomic/agent/auth.json`, run `/login`, and select **Use an API key**. You can also export an environment variable before you start Atomic:

```bash
export ANTHROPIC_API_KEY=API_KEY
atomic
```

Replace the following:

- `API_KEY`: your provider API key.

For the full credential precedence, see [Credential resolution order](/providers/reference#resolution-order). The order is `--api-key`, then `auth.json`, then the extension or `models.json` `apiKey`, then the built-in environment variable. For variables that are not for providers, see [Environment variables](/environment-variables).

The following table shows the environment variable and the `auth.json` key of each built-in provider:

| Provider | Environment variable | `auth.json` key |
| --- | --- | --- |
| Amazon Bedrock | `AWS_PROFILE`, `AWS_BEARER_TOKEN_BEDROCK`, or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ optional `AWS_SESSION_TOKEN`) | `amazon-bedrock` |
| Anthropic | `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY` | `anthropic` |
| Anthropic (API key only) | `ANTHROPIC_API_KEY` | `anthropic-api` |
| Ant Ling | `ANT_LING_API_KEY` | `ant-ling` |
| Azure | `AZURE_OPENAI_API_KEY` | `azure` |
| Baseten | `BASETEN_API_KEY` | `baseten` |
| Cerebras | `CEREBRAS_API_KEY` | `cerebras` |
| Cloudflare AI Gateway | `CLOUDFLARE_API_KEY` (+ `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_GATEWAY_ID`) | `cloudflare-ai-gateway` |
| Cloudflare Workers AI | `CLOUDFLARE_API_KEY` (+ `CLOUDFLARE_ACCOUNT_ID`) | `cloudflare-workers-ai` |
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek` |
| Fireworks | `FIREWORKS_API_KEY` | `fireworks` |
| GitHub Copilot | `COPILOT_GITHUB_TOKEN` | `github-copilot` |
| Google Decisions | Reuses `google` API key, `GEMINI_API_KEY`, or `GOOGLE_API_KEY` | *(uses `google`)* |
| Google Gemini | `GEMINI_API_KEY` | `google` |
| Gemini Images | Reuses `google` API key, `GEMINI_API_KEY`, or `GOOGLE_API_KEY` | *(uses `google`)* |
| Google Vertex AI | `GOOGLE_CLOUD_API_KEY` (or Application Default Credentials (ADC) / service account) | `google-vertex` |
| Groq | `GROQ_API_KEY` | `groq` |
| Hugging Face | `HF_TOKEN` | `huggingface` |
| Kimi For Coding | `KIMI_API_KEY` | `kimi-coding` |
| llama.cpp | `LLAMA_BASE_URL` (+ optional `LLAMA_API_KEY`) | `llama.cpp` |
| Meta | `META_API_KEY` | `meta` |
| MiniMax | `MINIMAX_API_KEY` | `minimax` |
| MiniMax (China) | `MINIMAX_CN_API_KEY` | `minimax-cn` |
| Mistral | `MISTRAL_API_KEY` | `mistral` |
| Moonshot AI | `MOONSHOT_API_KEY` | `moonshotai` |
| Moonshot AI (China) | `MOONSHOT_API_KEY` | `moonshotai-cn` |
| Morph | `MORPH_API_KEY` | `morph` |
| NVIDIA NIM | `NVIDIA_API_KEY` | `nvidia` |
| OpenAI | `OPENAI_API_KEY` | `openai` |
| OpenAI (API key only) | `OPENAI_API_KEY` | `openai-api` |
| OpenAI Decisions | Reuses `openai-api`, `openai` API key, or `OPENAI_API_KEY` (skips ChatGPT sign-in) | *(uses `openai-api` / `openai`)* |
| OpenAI Images | Reuses `openai-api`, `openai` API key, or `OPENAI_API_KEY` (skips ChatGPT sign-in) | *(uses `openai-api` / `openai`)* |
| OpenCode Go | `OPENCODE_API_KEY` | `opencode-go` |
| OpenCode Zen | `OPENCODE_API_KEY` | `opencode` |
| OpenRouter | `OPENROUTER_API_KEY` | `openrouter` |
| Qwen Token Plan Individual | `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY` | `qwen-token-plan-individual` |
| Qwen Token Plan Individual (China) | `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY` | `qwen-token-plan-individual-cn` |
| Qwen Token Plan Team | `QWEN_TOKEN_PLAN_TEAM_API_KEY` | `qwen-token-plan` |
| Qwen Token Plan Team (China) | `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY` | `qwen-token-plan-cn` |
| Together AI | `TOGETHER_API_KEY` | `together` |
| TypeSafe Jev | `TYPESAFE_API_KEY` | `typesafe` |
| Vercel AI Gateway | `AI_GATEWAY_API_KEY` | `vercel-ai-gateway` |
| xAI | `XAI_API_KEY` | `xai` |
| Xiaomi MiMo | `XIAOMI_API_KEY` | `xiaomi` |
| Xiaomi MiMo Token Plan (Amsterdam) | `XIAOMI_TOKEN_PLAN_AMS_API_KEY` | `xiaomi-token-plan-ams` |
| Xiaomi MiMo Token Plan (China) | `XIAOMI_TOKEN_PLAN_CN_API_KEY` | `xiaomi-token-plan-cn` |
| Xiaomi MiMo Token Plan (Singapore) | `XIAOMI_TOKEN_PLAN_SGP_API_KEY` | `xiaomi-token-plan-sgp` |
| ZAI | `ZAI_API_KEY` | `zai` |
| ZAI Coding Plan (China) | `ZAI_CODING_CN_API_KEY` | `zai-coding-cn` |

Know these provider-specific behaviors:

- **Z.AI and Baseten:**
  - Z.AI and Z.AI Coding Plan (China) use `glm-5.3` by default. They also have the multimodal `glm-5.3-flash`.
  - Baseten uses `zai-org/GLM-5.3` by default. It also has `zai-org/GLM-5.3-Fast` and `zai-org/GLM-5.3-Flash`.
  - GLM-5.3 entries support `low`, `high`, and `max` reasoning, but not `off`. When you need reasoning off, use `GLM-5.2`.
- **Qwen Token Plan:** Each region has separate Team and Individual providers. They all use `qwen3.8-max` by default. The legacy `QWEN_TOKEN_PLAN_API_KEY` and `QWEN_TOKEN_PLAN_CN_API_KEY` still work as fallbacks.
- **Xiaomi MiMo:** Reasoning models on `xiaomi` and `xiaomi-token-plan-*` support only `off` and `high`.
- **Kimi For Coding:** Uses OpenAI Chat Completions at `https://api.kimi.com/coding/v1`. If you override `baseUrl` in `models.json`, include `/v1`. Kimi Code models always think, so you cannot select `off`.

To see the catalog of a configured provider, use [`atomic --list-models`](/reference/cli#model-options).

### Auth file

Save credentials in `~/.atomic/agent/auth.json`. Atomic writes this file with `0600` permissions, so only the owner can read and write it. Atomic also reads the legacy `~/.pi/agent/auth.json` as a fallback:

```json
{
  "anthropic": { "type": "api_key", "key": "ANTHROPIC_API_KEY_VALUE" },
  "openai": { "type": "api_key", "key": "OPENAI_API_KEY_VALUE" },
  "openrouter": { "type": "api_key", "key": "OPENROUTER_API_KEY_VALUE" },
  "deepseek": { "type": "api_key", "key": "$DEEPSEEK_API_KEY" }
}
```

Replace the following:

- `ANTHROPIC_API_KEY_VALUE`: your Anthropic API key, or an `$ENV_VAR` reference, as the DeepSeek entry shows.
- `OPENAI_API_KEY_VALUE`: your OpenAI API key.
- `OPENROUTER_API_KEY_VALUE`: your OpenRouter API key.

API-key entries can also have an `env` map for the provider. When Atomic resolves these items, the values of the map override the process environment variables:

- Keys and headers.
- Cloud settings (Cloudflare, Azure, Vertex, Bedrock).
- Cache retention.
- `HTTP_PROXY` or `HTTPS_PROXY`.

For example:

```json
{
  "cloudflare-ai-gateway": {
    "type": "api_key",
    "key": "$CLOUDFLARE_API_KEY",
    "env": {
      "CLOUDFLARE_API_KEY": "API_KEY",
      "CLOUDFLARE_ACCOUNT_ID": "ACCOUNT_ID",
      "CLOUDFLARE_GATEWAY_ID": "GATEWAY_ID"
    }
  }
}
```

Replace the following:

- `API_KEY`: your Cloudflare API token.
- `ACCOUNT_ID`: your Cloudflare account ID.
- `GATEWAY_ID`: your Cloudflare AI Gateway slug.

**Key value syntax:** Each `key` value supports these forms:

- Literal strings.
- Environment interpolation: `"$ENV_VAR"` or `"${ENV_VAR}"`. For a literal `$` or `!`, use the escapes `$$` and `$!`.
- Shell commands, such as `"!op read 'op://vault/item/credential'"`.

In `auth.json`, Atomic caches `!command` results, also failures, for the life of the process. If a password-manager prompt fails one time, restart Atomic. In `models.json`, `!command` runs with no cache on each request. For the full syntax, timeout, and redaction rules, see [Value resolution](/models/reference#value-resolution).

## Cloud and enterprise providers {#cloud-and-gateway-providers}

These providers support cloud identity chains, enterprise gateways, or extra account parameters.

### Anthropic workload identity federation

Atomic enables workload identity federation when these conditions are true:

- No Anthropic API key, bearer token, or subscription sign-in is configured.
- `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, and `ANTHROPIC_IDENTITY_TOKEN_FILE` are all set.

The Anthropic SDK exchanges the identity token for a short-lived access token. It reads the token file again on each refresh. For this reason, keep that file updated during long sessions. When `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID` are set, Atomic sends them. API keys, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`, and custom authorization headers have priority over federation. Federation applies only to the `anthropic` provider.

### NVIDIA NIM

When Atomic selects NVIDIA NIM automatically, it uses `nvidia/nemotron-3.5-super-vl-120b-a12b`. To start a session on that model explicitly, run this command:

```bash
atomic --provider nvidia --model nvidia/nemotron-3.5-super-vl-120b-a12b
```

To see the catalog, use `--list-models` or `/model`. A model in the catalog is not a guarantee that your account can use it, or that the provider serves it.

### Azure

Use the `azure` provider for Azure OpenAI Responses models and Microsoft Foundry Chat Completions models. This includes `azure/deepseek-v4-pro`, which supports `low`, `medium`, and `high` reasoning. Export your Azure key and endpoint before you start Atomic:

```bash
export AZURE_OPENAI_API_KEY=API_KEY
export AZURE_OPENAI_BASE_URL=https://RESOURCE_NAME.openai.azure.com
# Also supported: https://RESOURCE_NAME.cognitiveservices.azure.com
# and Foundry endpoints: https://RESOURCE_NAME.services.ai.azure.com
# Or set resource name instead of base URL:
export AZURE_OPENAI_RESOURCE_NAME=RESOURCE_NAME

# Optional:
export AZURE_OPENAI_API_VERSION=2024-02-01
export AZURE_OPENAI_DEPLOYMENT_NAME_MAP=\
gpt-4=GPT4_DEPLOYMENT,gpt-4o=GPT4O_DEPLOYMENT
```

Replace the following:

- `API_KEY`: your Azure OpenAI API key.
- `RESOURCE_NAME`: your Azure resource name.
- `GPT4_DEPLOYMENT`: your Azure deployment name for `gpt-4`, if it is not the same as the model ID.
- `GPT4O_DEPLOYMENT`: your Azure deployment name for `gpt-4o`, if it is not the same as the model ID.

Atomic automatically changes root URLs to `/openai/v1`.

- `AZURE_OPENAI_API_VERSION` applies to Responses requests. The default is `v1`.
- `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` maps model IDs to custom Azure deployment names, for both APIs. The IDs that the session shows do not change.

Custom Azure models in `models.json` use `azure-openai-responses` by default. For Foundry Chat Completions deployments that are not in the list, set `"api": "openai-completions"`. At startup, Atomic automatically changes the legacy provider ID `azure-openai-responses` to `azure`.

### Amazon Bedrock

To do the guided setup of Bedrock, run `/login amazon-bedrock`. Select **Bearer token**, **AWS profile**, or **Existing AWS credential chain**. You can also export AWS credentials directly in your shell:

```bash
# Option 1: AWS profile
export AWS_PROFILE=PROFILE_NAME

# Option 2: IAM keys (add AWS_SESSION_TOKEN for temporary credentials)
export AWS_ACCESS_KEY_ID=ACCESS_KEY_ID
export AWS_SECRET_ACCESS_KEY=SECRET_ACCESS_KEY
export AWS_SESSION_TOKEN=SESSION_TOKEN

# Option 3: Bedrock bearer token
export AWS_BEARER_TOKEN_BEDROCK=BEARER_TOKEN

# Optional region (falls back to AWS_DEFAULT_REGION, then us-east-1)
export AWS_REGION=us-west-2
```

Replace the following:

- `PROFILE_NAME`: your named AWS profile from `~/.aws/config`.
- `ACCESS_KEY_ID`: your AWS Identity and Access Management (IAM) access key ID.
- `SECRET_ACCESS_KEY`: your AWS IAM secret access key.
- `SESSION_TOKEN`: your temporary AWS IAM session token. For permanent keys, do not set `AWS_SESSION_TOKEN`.
- `BEARER_TOKEN`: your Amazon Bedrock bearer token.

Amazon Elastic Container Service (ECS) task roles (`AWS_CONTAINER_CREDENTIALS_*`) and IAM Roles for Service Accounts (IRSA, `AWS_WEB_IDENTITY_TOKEN_FILE`) also work.

<Note>
**Bedrock credential precedence:** A bearer token saved in `auth.json` has the highest priority. If `auth.json` has no saved bearer token, an `AWS_BEARER_TOKEN_BEDROCK` environment variable has priority over an `AWS_PROFILE` saved in `auth.json`.
</Note>

To start a session on a Bedrock Claude model, run this command:

```bash
atomic --provider amazon-bedrock \
  --model us.anthropic.claude-sonnet-4-20250514-v1:0
```

Know these Bedrock behaviors:

- **Bedrock GPT-6 models:** Bedrock has `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `gpt-6-sol`, and `gpt-6-luna` as direct `openai.*` IDs. It also has them as `global.openai.*` and `us.openai.*` inference profiles. They have no Fast or Ultrafast variant. AWS has not published rates for `gpt-6.3-astra`, so Atomic shows its cost as $0. For the prices and the reasoning effort support of each profile, see [OpenAI built-in models](/models/reference#openai-built-in-models).
- **Application inference profiles and caching:** When a Claude model ID contains a model name that Atomic recognizes, prompt caching starts automatically. Some application inference profile Amazon Resource Names (ARNs) do not include the model name. For them, export `AWS_BEDROCK_FORCE_CACHE=1`. Also give custom GPT inference profiles a GPT name that Atomic recognizes in `models.json`, so that Atomic sends the reasoning effort.
- **Bedrock API proxies:** Set `AWS_ENDPOINT_URL_BEDROCK_RUNTIME=https://bedrock-proxy.example.com/bedrock`. If the proxy signs the requests, set `AWS_BEDROCK_SKIP_AUTH=1`. If your proxy does not support HTTP/2, set `AWS_BEDROCK_FORCE_HTTP1=1`.
- **Bedrock retries:** If `retry.provider.maxRetries` is unset, Atomic keeps the AWS retry count. Bedrock still stops the retries when a rate limit or server error asks for a wait longer than `retry.provider.maxRetryDelayMs`. The default is 60 seconds. As a result, chat can use the next applicable fallback. For settings and examples, see [Retry](/settings#retry).

### Cloudflare AI Gateway

Save `CLOUDFLARE_API_KEY` with `/login`. You can also export it, with your account ID and your gateway slug, before you start Atomic:

```bash
export CLOUDFLARE_API_KEY=API_KEY
export CLOUDFLARE_ACCOUNT_ID=ACCOUNT_ID
export CLOUDFLARE_GATEWAY_ID=GATEWAY_ID
atomic --provider cloudflare-ai-gateway --model "claude-sonnet-4-5"
```

Replace the following:

- `API_KEY`: your Cloudflare API token.
- `ACCOUNT_ID`: your Cloudflare account ID.
- `GATEWAY_ID`: the AI Gateway slug that you created in the Cloudflare dashboard, in **AI > AI Gateway**.

Cloudflare AI Gateway routes to Workers AI (`/compat` with `workers-ai/@cf/...` IDs), OpenAI (`/openai`), and Anthropic (`/anthropic`). Gateway authentication sends `CLOUDFLARE_API_KEY` in `cf-aig-authorization`. Use **unified billing** or **stored bring your own key (BYOK)** in the Cloudflare dashboard. They are better than inline BYOK, which needs an upstream `Authorization` header in `models.json`.

**Cloudflare Workers AI binding (no API token):** In a Cloudflare Worker in the account of the gateway, do these steps:

1. Bind `env.AI` in `wrangler.toml` (`[ai]\nbinding = "AI"`, and `CLOUDFLARE_GATEWAY_ID`).
2. Override `cloudflare-ai-gateway` through `atomic.registerProvider()`. Use `createGatewayBindingFetch({ binding: env.AI })` and `CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL`, which `@bastani/atomic` exports:

```typescript
import {
  CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL,
  createGatewayBindingFetch,
  type AiGatewayBinding,
} from "@bastani/atomic";
import {
  streamSimple as anthropicStreamSimple,
} from "@bastani/atomic-ai/api/anthropic-messages";

// Inside an inline SDK extension factory where
// `env: { AI: AiGatewayBinding; CLOUDFLARE_GATEWAY_ID: string }` is in scope:
const bindingPrefix =
  `https://workers-binding.ai/ai-gateway/gateways/${env.CLOUDFLARE_GATEWAY_ID}`;
await atomic.registerProvider("cloudflare-ai-gateway", {
  apiKey: CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL,
  api: "anthropic-messages",
  streamSimple: (model, context, options) =>
    anthropicStreamSimple(
      { ...model, baseUrl: `${bindingPrefix}/anthropic` },
      context,
      {
        ...options,
        fetch: createGatewayBindingFetch({ binding: env.AI }),
      },
    ),
});
```

`createGatewayBindingFetch` needs a binding that has `fetch()`. Atomic does not support bindings with only `gateway(id).run(...)`. It sends requests with no change to `${bindingPrefix}/{provider}/...`. For other routes, use `openai-completions` or `openai-responses` with `${bindingPrefix}/compat` or `${bindingPrefix}/openai`. See [TypeScript SDK](/sdk) and [Override a built-in provider](/custom-provider/override).

### Cloudflare Workers AI

Save `CLOUDFLARE_API_KEY` with `/login`, or export it with `CLOUDFLARE_ACCOUNT_ID`:

```bash
export CLOUDFLARE_API_KEY=API_KEY
export CLOUDFLARE_ACCOUNT_ID=ACCOUNT_ID
atomic --provider cloudflare-workers-ai --model "@cf/moonshotai/kimi-k2.6"
```

Replace the following:

- `API_KEY`: your Cloudflare API token.
- `ACCOUNT_ID`: your Cloudflare account ID.

Atomic sets `x-session-affinity` automatically for [prefix caching](https://developers.cloudflare.com/workers-ai/features/prompt-caching/). Workers AI also includes built-in classifiers that use the same credentials:

- Cloudflare Clef (`@cf/cloudflare/clef`, `@cf/cloudflare/clef-flash`, `@cf/cloudflare/clef-omni`), with a maximum of four PNG, JPEG, or WebP images.
- TypeSafe Jev (`typesafe/jev`, `typesafe/jev-1.14.0`), with PNG or JPEG images.

See [Use classifier models](/models#use-classifier-models).

### Google Vertex AI

To configure a **Google Cloud API key**, **Application Default Credentials**, or a **Service account credentials file**, run `/login google-vertex`. You can also export environment variables directly:

```bash
# Option 1: Application Default Credentials
gcloud auth application-default login
# GCLOUD_PROJECT also works as a fallback:
export GOOGLE_CLOUD_PROJECT=PROJECT_ID
export GOOGLE_CLOUD_LOCATION=us-central1

# Option 2: Service account key file
export GOOGLE_APPLICATION_CREDENTIALS=SERVICE_ACCOUNT_KEY_PATH

# Option 3: Google Cloud API key
export GOOGLE_CLOUD_API_KEY=API_KEY
```

Replace the following:

- `PROJECT_ID`: your Google Cloud project ID.
- `SERVICE_ACCOUNT_KEY_PATH`: the absolute path to your service account JSON key file.
- `API_KEY`: your Google Cloud API key.

## Specialized providers

Classifiers, image models, and remote compactors never show in `/model`, and they never run as your chat model.

### Gemini Decisions {#gemini-decisions}

`google-decisions/gemini-decision-1` uses the [Gemini Decisions API](https://aistudio.google.com/docs/decisions-api) of Google. It answers yes/no, choice, and score questions about text and images. It is a classifier, not a chat model.

<Note>
Nobody has confirmed Gemini Decisions against the live API yet. Report problems on [#6788](https://github.com/bastani-inc/atomic/issues/6788).
</Note>

To configure Gemini Decisions as your decision model:

1. If you already saved a Gemini key with `/login google`, use it. If not, [get a Gemini API key from Google AI Studio](https://aistudio.google.com/app/apikey). Then run `/login google`, or set `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) before you start Atomic.
   - Atomic examines the saved `google` key first, then `GEMINI_API_KEY`, then `GOOGLE_API_KEY`.
   - There is no `/login google-decisions` entry. The API is not available through Vertex AI.
2. Open `/settings` → **Decision model**, and select `google-decisions/gemini-decision-1`. This applies immediately, without `/reload`. You can also add this setting to [`settings.json`](/settings#decisionmodel) and run `/reload`:

   ```json
   { "decisionModel": "google-decisions/gemini-decision-1" }
   ```

A saved key alone does not set your decision model. To clear the decision model, select **Not set** in `/settings`, or set `decisionModel` to `""`. To use Gemini only for some requests, keep `decisionModel` unset and give the model directly. In codemode, get the model with `models.getModelOfType("classifier", "google-decisions", "gemini-decision-1")`, and give it to [`models.classify()`](/codemode#classify).

**Limits:**

- Each request can contain 1 to 1,000 questions.
- Choice questions need 2 to 255 options. Score questions need 2 to 255 levels.
- Google applies the 262,144-token limit to the input and all questions together.
- Atomic sends images inline, and it limits the encoded request to 100 MB.

See the [supported image formats](https://aistudio.google.com/docs/decisions-api#input) and the [request limits](https://aistudio.google.com/docs/decisions-api#limits) of Google.

The following table shows frequent Gemini Decisions errors, and what to do:

| Error | What to do |
| --- | --- |
| No key, refused key, or permission denied (`HTTP 400` with `API_KEY_INVALID`, `401`, or `403`) | Save a valid Gemini Developer API key with `/login google`, or examine `GEMINI_API_KEY` and `GOOGLE_API_KEY`. A Vertex credential does not work. |
| Request that is not valid or too large (`HTTP 400` or `413`) | Examine the question and option counts. Make the input shorter, divide the questions across calls, or remove large images. |
| Model or endpoint not found (`HTTP 404`) | Make sure that you used `google-decisions/gemini-decision-1`. If you use a proxy, make sure that it sends the requests to the Gemini Decisions endpoint. |
| Temporary rate limit (`HTTP 429`) or server error (`HTTP 5xx`) | Atomic can try again. It obeys the wait time of a temporary rate limit only if the wait is in the retry cap. A longer wait or an exhausted daily quota skips retries on the same model. See the [rate limits of Google](https://aistudio.google.com/docs/rate-limits#gemini-decision). |
| Google blocks the input, or returns an answer that is not valid | Atomic does not try the same request again. Change the input. If the problem continues, select a different classifier. |

When fallback is allowed, structured decisions try the next applicable candidate or the current chat model. A chat fallback does not return probabilities. Direct codemode calls report the failure, and they do not select a different model. See [Structured decision limits](/sdk/structured-decisions#provider-behavior-and-limits).

### Gemini Images {#gemini-images}

`google-images` generates and edits images with Google's Nano Banana models, such as `gemini-nano-banana-3` and `gemini-3-pro-image`. It uses the [Gemini API](https://ai.google.dev/gemini-api/docs/image-generation). Call these models from [codemode](/codemode#gemini-image-options-and-constraints) or from an extension. They never show in `/model`.

- **Key:** Atomic uses your Gemini API key in this order: the key that you saved with `/login google`, `GEMINI_API_KEY`, then `GOOGLE_API_KEY`. There is no `/login google-images` entry. A Vertex AI credential does not work.
- **Privacy:** Atomic asks Google not to store the requests. Atomic does not follow a redirect, so your key goes only to the configured endpoint.
- **Errors:** A blocked prompt or image returns a `moderation-blocked` error. A used-up daily quota returns `quota-exceeded`. Atomic does not retry either error.

For the models and their options, see [Use image models](/models#use-image-models).

### TypeSafe Jev {#typesafe-jev}

`typesafe/jev-latest` and `typesafe/jev-1.14.0` are the direct TypeSafe classifiers of Atomic. Save your key with `/login typesafe`, or set `TYPESAFE_API_KEY`. Stored credentials have priority.

Know these rules when you use TypeSafe Jev:

- **Selection:** Select a registered classifier in [`decisionModel`](/settings#decisionmodel) (`/settings` → **Decision model**). The change applies live, without `/reload`. You can also give it directly to `structured_output` or `generateStructuredOutput()`.
  - `decisionModel` is unset by default. Until you configure it, the first decision causes an error. Saved TypeSafe credentials never select a decision model automatically.
  - Compaction never uses classifiers. A `compactionModel` that names a classifier resets to `"auto"`. See [Select a compaction model](/compaction/custom-compactors#select-a-compaction-model).
- **Context and images:** Direct TypeSafe classifiers support a maximum of 262K tokens. Requests larger than the default 64K window of TypeSafe are slower and less accurate. They support PNG or JPEG images, 280 to 1,568 px on each side. Atomic attaches images in an `images` array on the state. States that already define `images` cannot attach images.
- **Gateway Jev:** Atomic also registers Jev classifiers on these gateways:
  - **OpenRouter:** `openrouter/~typesafe/jev-latest`, `typesafe/jev-1.13`, `typesafe/jev-1.14`. 262K, with images.
  - **Vercel AI Gateway:** `vercel-ai-gateway/typesafe-ai/jev`, `jev-1.13.0`, `jev-1.14.0`. 32K, text only.
  - **OpenCode Zen:** `opencode/jev-1.13`, `jev-1.13-free`. 32K, text only.
- **Failures and fallback:** Atomic skips classifier candidates when a schema is not a finite Choice. For missing credentials, size refusals, refusals, or malformed classifier output, Atomic uses your chat model or the next candidate. `HTTP 401` shows a key that is not valid, `HTTP 422` a contract error, and `HTTP 429` or `529` a rate limit or an overload. See [Structured decision limits](/sdk/structured-decisions#provider-behavior-and-limits).

For all built-in classifiers and image models, see [Use classifier models](/models#use-classifier-models) and [Use image models](/models#use-image-models). The classifiers include Gemini Decisions, OpenAI Decisions, Cloudflare Clef, OpenRouter, Vercel AI Gateway, and local `llama.cpp`. The image models are `openai-images`, `google-images`, and `openrouter`.

### Morph compaction {#morph-compaction}

To save a Morph API key in `~/.atomic/agent/auth.json`, run `/login morph`. You can also export `MORPH_API_KEY`. Stored credentials have priority.

Select `morph/morph-compactor`, or a custom remote compactor, in `/settings` → **Compaction model**. The change applies live, without `/reload`. You can also set `"compactionModel": "morph/morph-compactor"` in `settings.json`. To customize parameters such as `compression_ratio` or `preserve_recent`, use `modelOverrides` in `~/.atomic/agent/models.json`. See [Configure Morph or add a custom compactor](/compaction/custom-compactors#configure-morph-or-add-a-custom-compactor).

During compaction, Morph gets the conversation without thinking blocks. It returns a summary that replaces the conversation. The agent keeps the exact session history for recovery. Use Morph only if your policy lets you send conversation content to Morph. For missing credentials, HTTP errors, timeouts, or output that Atomic cannot use, Atomic automatically uses memory compaction. See [Custom compaction models](/compaction/custom-compactors).

## Local and custom providers

Use local or custom providers when you run models on your own hardware, connect through an internal proxy, or build a custom protocol.

### llama.cpp {#llama-cpp}

To connect Atomic to a local `llama.cpp` router server, use `/login llama.cpp` or `LLAMA_BASE_URL`. To manage local GGUF models, use `/llama`. See [Run local models with llama.cpp](/llama-cpp).

### Custom providers {#custom-providers}

Select static configuration or TypeScript extensions:

- **With `models.json`:** Add Ollama, LM Studio, vLLM, API proxies, or custom remote compactors. They can use OpenAI Completions, OpenAI Responses, Anthropic Messages, or Google Generative AI. See [Configure custom models](/models).
- **With extensions:** Write custom streaming, image, classifier, or compactor APIs, dynamic model discovery, or OAuth flows. See [Build custom providers](/custom-provider) and the [GitLab Duo custom provider example](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/custom-provider-gitlab-duo).

## Verify credentials before a session {#verify-readiness-before-a-session}

To verify the effective credentials in continuous integration (CI), in scripts, or before you start a session, run `atomic auth check`:

```bash
atomic auth check --provider anthropic
atomic auth check --model openai-codex/gpt-6.2-sol --json
atomic auth check --provider anthropic --no-refresh
```

The command reports readiness in these ways:

- **Status and exit codes:** Shows `ready` (exit `0`), `not_ready` (exit `1`), or `invalid` (exit `2`).
- **JSON output (`--json`):** Returns `{ status, provider, authType?, reason?, credentials? }`. The `reason` values are `provider_not_found`, `credentials_not_configured`, `credential_expired`, `credential_not_available`, and `invalid_state`.
- **OAuth refresh or read-only check:** By default, checks refresh expired OAuth tokens through the locked `auth.json` path. For a read-only check that never creates, locks, or writes files, add `--no-refresh`.
- **Opt-in credential export (`--credentials`):** By default, readiness output does not include secret values.
  - To write the resolved credential to stdout, or to the JSON `credentials` field, add `--credentials` with `--provider` or an exact `--model`.
  - When `--no-refresh` prevents a refresh, OAuth exports need a minimum of 30 minutes of remaining life.
  - Statuses that are not ready, or not valid, go to **stderr**, so stdout stays empty. The exception is exit `9`, which reports a partial write to stdout. Discard those bytes. Exit `8` means that Atomic wrote nothing.

Some external tools or proxies need a raw API key or a refreshed OAuth bearer token on stdout. For them, use `atomic auth print-api-key --model MODEL_ID` or `atomic auth print-bearer-token --model MODEL_ID [--min-expiry DURATION]`. The default of `--min-expiry` is `30m`. See [CLI credential commands](/reference/cli#credential-commands) and [Security: credential export](/security#credential-export).

## Troubleshoot providers {#troubleshooting}

Use these checks for frequent sign-in and credential problems:

- **`421 Misdirected Request` on GitHub Copilot:** A business or enterprise personal access token went to the individual Copilot host. Export `COPILOT_API_TARGET` with the Copilot host of your organization.
- **`HTTP 401` or a revoked OAuth token:** If a different window did not already refresh the token, run `/logout PROVIDER_ID`. Then run `/login PROVIDER_ID` to save a new sign-in.
- **A password-manager `!command` in `auth.json` continues to fail after you unlock your vault:** `auth.json` caches `!command` results, also failures, for the life of the process. Restart Atomic after you unlock the vault.
- **The browser callback fails over SSH:** Paste the final redirect URL or the authorization code into the `/login` prompt. You can also run `atomic auth login PROVIDER_ID --no-browser` from your terminal.
- **The provider is still authenticated after `/logout`:** `/logout` removes only entries in `auth.json`. Unset the environment variable, or remove the `models.json` `apiKey` that the sign-out notice names.

## Next steps

<Columns cols={2}>
  <Card title="Choose a model" href="/models/choose-a-model">
    Change models and thinking levels, scope models, set fallbacks, and troubleshoot selection.
  </Card>
  <Card title="Run local models with llama.cpp" href="/llama-cpp">
    Connect a local llama.cpp router server for local chat models and classifiers.
  </Card>
  <Card title="Configure custom models" href="/models">
    Add Ollama, vLLM, proxies, image models, classifiers, and remote compactors.
  </Card>
  <Card title="Provider reference" href="/providers/reference">
    The credential precedence order, normalized stop reasons, and GitHub Copilot error classes.
  </Card>
</Columns>
