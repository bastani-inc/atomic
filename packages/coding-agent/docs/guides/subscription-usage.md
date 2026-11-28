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
| **Anthropic Claude** (`anthropic`) | The five-hour and weekly windows, model-specific weekly windows such as Sonnet and Opus, and whether extra usage is on. Anthropic can bill use from tools like Atomic separately from what the Claude plan includes. |
| **Grok** (`xai`) | Weekly credits, per-product use, and monthly use on accounts with monthly billing. |
| **GitHub Copilot** (`github-copilot`) | Premium requests, chat, and completions if your plan reports them. Some of these may be unlimited. |
| **Kimi Code** (`kimi-coding`) | The short and longer limits Kimi reports for your plan, including separate code use when available. |
| **OpenRouter sign-in** (`openrouter`) | The sign-in’s credit cap, amount left, and spending in USD, not a subscription window. |
| **Sign in with ChatGPT for the OpenAI API** (`openai`) | Figures from the account’s last model response. If it did not report subscription windows, Atomic shows the request and token limits instead. For full plan windows, sign in through OpenAI Codex (`openai-codex`). |
| **Meta** | This sign-in does not report subscription usage. |

### If an account has no usage numbers

Read the message below the account name. If a provider’s check fails, other accounts can still show their usage. Where possible, Atomic shows figures from a recent reply and marks them as older.

| What the report says | What it means and what to do |
| --- | --- |
| API key (`api_key`) | You pay for API use instead of using a subscription allowance. Check the provider’s billing dashboard. |
| No subscription figures (`unsupported`, `no_subscription`) | That provider or account does not make plan figures available to Atomic. Check its own usage page. |
| Not signed in (`not_signed_in`) or sign in again (`sign_in_again`) | There’s no saved sign-in for this account, or the provider rejected it. Use `/login` or `atomic auth login <provider>`. |
| Claude login lacks usage access (`needs_profile_scope`) | A setup token can run models but can’t read usage. Use `/login anthropic` or `atomic auth login anthropic` and complete the full Claude sign-in instead. If you set a setup token in your environment, remove it when switching. |
| No access (`forbidden`) | The provider did not grant this login permission to read its usage. Check the account’s permissions or its usage page. |
| No usage observed yet (`not_observed`) | Send a normal prompt with that ChatGPT sign-in, then reopen `/usage` or press `r`. The standalone CLI can’t read figures from an open session’s last reply; use RPC to check that session from a script. |
| Offline (`offline`) | Atomic did not contact the provider. Turn off offline mode and try again if you want a live check. |
| Too many checks (`rate_limited`) | Wait a little before trying again. |
| Timeout, connection, or provider error (`timeout`, `request_failed`, `http_error`, `malformed`) | The provider was unreachable, too slow, or returned a report Atomic could not read. Press `r` to retry; if it persists, check the provider’s own usage page. |

## Check from a script

Use the text report in a terminal and the JSON report in scripts. Neither starts a chat.

```bash
atomic usage
atomic usage --json
```

`--json` prints one JSON object. A successful report can contain unavailable accounts or accounts that failed to load, so check `status` on each account. An RPC client can send `{"type":"get_usage"}` to read the same report from its open session.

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
        { "label": "Session", "usedPercent": 42.5, "durationSeconds": 18000, "resetsAt": "2026-11-28T16:30:00.000Z" },
        { "label": "Weekly", "usedPercent": 87, "durationSeconds": 604800, "resetsAt": "2026-11-30T17:16:00.000Z" }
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
| `plan`, `resetCredits` | Optional. The provider’s plan name and the number of reset credits still available. |
| `credits`, `extraUsage` | Optional. `credits` describes ordinary usage credits: whether you have any (`available`), whether they’re unlimited (`unlimited`), and how many remain (`balance`). `extraUsage` says whether Claude’s paid extra use is on (`enabled`) and how much of it has been used (`usedPercent`), if known. |
| `creditCap`, `unlimitedWindows` | Optional. The OpenRouter cap (`limit`, or `null` if uncapped), dollars left (`remaining`), how often it resets (`reset`), and dollars used this day, week, or month (`dailyUsed`, `weeklyUsed`, `monthlyUsed`). `unlimitedWindows` lists any limits the provider reports as unlimited. |
| `reason`, `message` | On `unavailable`, `failed`, or `recent_response` results, a code for scripts and a plain explanation for people. |

The [account message table](#if-an-account-has-no-usage-numbers) explains the codes. If Atomic shows figures from a recent reply, `reason` still explains why the latest check did not return figures.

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
