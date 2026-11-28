---
title: "Check subscription usage"
sidebarTitle: "Subscription usage"
description: "See how much of your AI subscriptions you have used and when the limits reset."
---

Type `/usage` in Atomic to check your signed-in accounts without interrupting a reply. **Current** marks the account selected in the session. Press `r` for a fresh check, the arrow keys to scroll if needed, or `Esc` to close.

```text
Subscription usage

OpenAI Codex · Current · openai-codex
Session (5 h)    █████░░░░░░░   42.5% used  Resets in 2 h 14 min · Sat 4:30 PM
Weekly (7 d)     ██████████░░     87% used  Resets in 2 d 3 h · Mon 5:16 PM
Reset credits: 1 available
```

Usage windows vary by plan. An account may have a short window, a weekly window, a different window, or none. Atomic draws a bar only for a window the provider reports. A full bar means that window is exhausted. The reset time next to the countdown is in your terminal’s local time. Checking usage never spends a credit or changes a setting. The numbers come from the provider, not from token or cost totals for this Atomic session.

| Sign-in | What you can see |
| --- | --- |
| **OpenAI Codex** (`openai-codex`) | The short and weekly windows, extra model limits, plan, usage credits, and reset credits when reported. |
| **Anthropic Claude** (`anthropic`) | The five-hour and weekly windows, model-specific weekly windows such as Sonnet and Opus, and whether extra usage is on. Anthropic can bill third-party harness activity separately from included Claude plan limits. |
| **Grok** (`xai`) | Weekly credits, per-product use, and monthly use on accounts with monthly billing. |
| **GitHub Copilot** (`github-copilot`) | Premium requests, chat, and completions if your plan reports them. Some of these may be unlimited. |
| **Kimi Code** (`kimi-coding`) | The short and longer limits Kimi reports for your plan, including separate code use when available. |
| **OpenRouter sign-in** (`openrouter`) | The sign-in’s credit cap, amount left, and spending in USD, not a subscription window. |
| **Sign in with ChatGPT for the OpenAI API** (`openai`) | Figures from the account’s last model response. If it did not report subscription windows, Atomic shows the request and token limits instead. For full plan windows, sign in through OpenAI Codex (`openai-codex`). |
| **Meta** | This sign-in does not report subscription usage. |

### If an account has no usage numbers

- **API key:** The account is billed for API use, not metered against a subscription window. Check its billing dashboard instead.
- **Claude login lacks usage access:** Setup tokens can run models without permission to read usage. Use `/login anthropic` or `atomic auth login anthropic` and complete the Claude sign-in flow instead of pasting a setup token. If you supplied the setup token as an environment variable, remove it when switching to the full sign-in.
- **No usage observed yet:** Send a normal prompt with that ChatGPT sign-in, then reopen `/usage` or press `r`. Atomic does not make a separate request for this login. These figures stay in the running session or SDK process; `atomic usage` starts a new process, so use the session’s RPC if you need its last observed figures.
- **Sign in again:** The provider did not accept the saved login. Use `/login` in Atomic or `atomic auth login <provider>` in a terminal.
- **Timed out or could not read usage:** Press `r` to retry. If Atomic has figures from a recent model response for that account, it shows them as estimates instead. Other accounts can still show their usage. Offline mode skips usage requests.

## Check from a script

Run `atomic usage` for a plain-text report, or `atomic usage --json` for one JSON object on stdout. Neither starts a chat. A successful report can contain unavailable accounts or accounts that failed to load, so check `status` on each account. An RPC client can send `{"type":"get_usage"}` to read the same report from its open session.

```json
{
  "accounts": [
    {
      "provider": "openai-codex",
      "name": "OpenAI Codex",
      "current": true,
      "status": "ready",
      "source": "live",
      "windows": [
        { "label": "Session", "usedPercent": 42.5, "durationSeconds": 18000, "resetsAt": "2026-11-28T16:30:00.000Z" }
      ],
      "resetCredits": 1
    },
    {
      "provider": "anthropic",
      "name": "Anthropic",
      "current": false,
      "status": "unavailable",
      "reason": "needs_profile_scope",
      "message": "This login lacks usage access (user:profile). Sign in to Claude again without a setup token."
    }
  ]
}
```

### JSON and SDK contract

`atomic usage --json` and the SDK return the same stable `SubscriptionUsageReport` structure. Credentials, tokens and raw provider responses are never part of the report. Fields described as optional are omitted when not reported; missing values do not mean zero. Consumers can ignore new fields or reason codes if added in the future.

| Field | Meaning |
| --- | --- |
| `accounts` | An array of results. It is empty if there are no accounts to check. |
| `provider`, `name`, `current` | Atomic’s account ID (including any alias), its display name, and whether it is the session’s selected provider or, outside a session, the configured default. When no default is known, all values are `false`. |
| `status` | `ready` means usage data is available; `unavailable` explains why there are no subscription figures; `failed` means the check did not complete. |
| `source`, `observedAt` | On `ready`, `live` means the provider’s usage service supplied the data (possibly cached briefly); `recent_response` means Atomic fell back to a recent model response; `last_request` means the data came from an ordinary model response without a separate usage request. `observedAt` is present for `last_request` and records when Atomic saw the data (ISO 8601 UTC). |
| `windows` | On `ready`, a list of reported limits, possibly empty. Each window has a `label`, exact numeric `usedPercent` (0 means unused, 100 means full, and a provider may report more than 100), `durationSeconds`, and an ISO 8601 `resetsAt` in UTC. Unknown lengths and resets are `null`. Missing windows are not added to the list. |
| `rateLimits` | Optional limits from the last OpenAI API request, distinct from subscription windows. Each entry says whether it covers `requests` or `tokens` (`kind`), plus any `limit`, `remaining`, or `resetsAt` the provider reported. |
| `plan`, `resetCredits`, `credits`, `extraUsage` | Optional. `plan` is the provider’s plan name. `resetCredits` is the count available, not the count spent. Ordinary usage `credits` may have `available`, `unlimited`, or `balance`. `extraUsage` has an `enabled` boolean and an optional `usedPercent`. |
| `creditCap`, `unlimitedWindows` | Optional. `creditCap` has `limit` (`null` means no cap set), `remaining`, a `reset` cadence, and `dailyUsed`, `weeklyUsed`, or `monthlyUsed` in USD. `unlimitedWindows` names any quota buckets the provider reports as unlimited. |
| `reason`, `message` | On `unavailable`, `failed`, or `recent_response` results, a code for scripts and a plain explanation for people. |

`unavailable` reason codes are `api_key`, `unsupported`, `not_signed_in`, `not_observed`, `offline`, `no_subscription`, `needs_profile_scope`, `sign_in_again`, and `forbidden`. A failed check uses `rate_limited`, `timeout`, `malformed`, `http_error`, or `request_failed`. A fallback carries the reason the direct check did not provide figures.

## Check from the SDK

Install `@bastani/atomic` and import `getSubscriptionUsage`. It checks all configured accounts by default. Pass `accounts` to check selected IDs, `maxAgeMs: 0` to skip the cache (normally one minute), or `signal` to cancel the whole check. To include accounts registered only on an SDK session, pass `modelRuntime: session.modelRuntime`.

```typescript
import { getSubscriptionUsage } from "@bastani/atomic";

const { accounts } = await getSubscriptionUsage({
  accounts: ["openai-codex", "anthropic"],
  signal: AbortSignal.timeout(10_000),
});

// In CI, compare the same window across accounts, not a session against a week.
const byWeeklyCapacity = accounts.flatMap((account) => {
  if (account.status !== "ready" || account.source !== "live") return [];
  const weekly = account.windows.find((window) => window.label === "Weekly");
  return weekly ? [{ provider: account.provider, remaining: Math.max(0, 100 - weekly.usedPercent) }] : [];
}).sort((a, b) => b.remaining - a.remaining);
```

An aborted signal or an unreadable account store rejects the SDK call. A problem with one provider belongs to that account’s result and does not reject the report.
