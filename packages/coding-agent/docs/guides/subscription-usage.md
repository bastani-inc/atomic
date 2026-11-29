---
title: "Check subscription usage"
sidebarTitle: "Subscription usage"
description: "See how much of your AI subscriptions you have used and when the limits reset."
---

Type `/usage` to check the account for the selected model without interrupting a reply. A window shows the percentage used and when the allowance resets. If no figures are available, the panel says **Not available** under the account name. Figures can appear in the open panel as a reply comes in.

```text
Subscription usage

  Anthropic account 2 · anthropic-2
  Weekly (7 d)  ████░░░░░░░░     37% used  Resets in 3 d 20 h · Wed 1:00 PM

  Esc close  r refresh
```

Times are local. Press `r` to check again or `Esc` to close. If the panel shows a scroll hint, use the arrow keys or mouse wheel. Checking usage does not spend reset credits. For the current chat’s token counts and costs, use `/session` instead.

| Sign-in | What you can see |
| --- | --- |
| **OpenAI Codex** (`openai-codex`) | The short and weekly windows, extra model limits, plan, usage credits, and reset credits when reported. |
| **Anthropic Claude** (`anthropic`) | The five-hour and weekly windows, model-specific weekly windows such as Sonnet and Opus, and whether extra usage is on. Anthropic can bill use from tools like Atomic separately from what the Claude plan includes. |
| **Grok** (`xai`) | Weekly credits, per-product use, and monthly use on accounts with monthly billing. |
| **GitHub Copilot** (`github-copilot`) | Premium requests, chat, and completions if your plan reports them. Some of these may be unlimited. |
| **Kimi Code** (`kimi-coding`) | The short and longer limits Kimi reports for your plan, including separate code use when available. |
| **OpenRouter sign-in** (`openrouter`) | The sign-in’s credit cap, amount left, and spending in USD, not a subscription window. |
| **Sign in with ChatGPT for the OpenAI API** (`openai`) | Subscription windows or request and token limits from the most recent reply. |

## Check from a script

The CLI, SDK, and RPC reports list every configured account, not just the selected one. They include usage figures when available and a status for each account. Use the text report in a terminal or the JSON report in scripts. Neither CLI command starts a chat.

```bash
atomic usage
atomic usage --json
```

Add `--offline` to list accounts without contacting providers. If there are no accounts, the JSON report is `{"accounts":[]}`.

`--json` prints one object. Check each account’s `status`; the report can include some accounts with figures and some without. An RPC client can send [`get_usage`](/rpc/protocol#get_usage) to read the same report for an open session.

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
        { "label": "Weekly", "usedPercent": 87, "durationSeconds": 604800, "resetsAt": "2026-11-30T17:16:00.000Z" }
      ]
    }
  ]
}
```

### JSON and SDK contract

`atomic usage --json` and the SDK return the same stable `SubscriptionUsageReport` structure. Credentials, tokens and raw provider responses are never part of the report. Optional fields are omitted when not reported. Missing values do not mean zero.

| Field | Meaning |
| --- | --- |
| `accounts` | An array of results. It is empty if there are no accounts to check. |
| `provider`, `name`, `current` | `provider` is the account ID, such as `openai-codex`. `name` is the display name. `current` is `true` for the selected account in an open session or the configured default in a standalone report, if known. |
| `status` | `ready` means figures are available. `unavailable` means there are no figures. `failed` means the check did not complete. |
| `source`, `observedAt` | For a `ready` account, `live` means a provider usage check supplied the figures. Atomic can reuse those figures briefly. `recent_response` means a live check did not supply figures, so Atomic used a recent reply. `last_request` means the figures came from an ordinary reply without a separate usage check. `observedAt` on `last_request` is when Atomic saw those figures, in UTC. |
| `windows` | The limits the provider reported. Each has a `label` such as `Weekly`, a `usedPercent`, a length in seconds (`durationSeconds`), and a reset time in UTC (`resetsAt`). A percentage of `0` means unused, `100` means full, and some providers report more than `100`. Unknown lengths and reset times are `null`. |
| `rateLimits` | Optional limits from the last OpenAI API request, distinct from subscription windows. Each entry says whether it covers `requests` or `tokens` (`kind`), plus any `limit`, `remaining`, or `resetsAt` the provider reported. |
| `plan`, `resetCredits` | Optional. The provider’s plan name and the number of reset credits still available. |
| `credits`, `extraUsage` | Optional. `credits` describes ordinary usage credits: whether you have any (`available`), whether they’re unlimited (`unlimited`), and how many remain (`balance`). `extraUsage` says whether Claude’s paid extra use is on (`enabled`) and how much of it has been used (`usedPercent`), if known. |
| `creditCap`, `unlimitedWindows` | Optional. The OpenRouter cap (`limit`, or `null` if uncapped), dollars left (`remaining`), how often it resets (`reset`), and dollars used this day, week, or month (`dailyUsed`, `weeklyUsed`, `monthlyUsed`). `unlimitedWindows` lists any limits the provider reports as unlimited. |
| `reason`, `message` | Optional status details for software reading the report. |

## Check from the SDK

Install `@bastani/atomic` and import `getSubscriptionUsage`. It checks all configured accounts by default. Pass `accounts` to check selected IDs, `maxAgeMs: 0` to skip the cache (normally one minute), or `signal` to cancel the whole check. To include accounts registered only on an SDK session, pass `modelRuntime: session.modelRuntime`.

```typescript
import { getSubscriptionUsage } from "@bastani/atomic";

const { accounts } = await getSubscriptionUsage({
  accounts: ["openai-codex", "anthropic"],
  signal: AbortSignal.timeout(10_000),
});

const byWeeklyCapacity = accounts.flatMap((account) => {
  if (account.status !== "ready" || account.source !== "live") return [];
  const weekly = account.windows.find((window) => window.label === "Weekly");
  if (!weekly) return [];
  return [{ provider: account.provider, remainingPercent: Math.max(0, 100 - weekly.usedPercent) }];
}).sort((a, b) => b.remainingPercent - a.remainingPercent);

if (byWeeklyCapacity.length) console.table(byWeeklyCapacity);
else console.log("No current weekly usage was reported.");
```

This example compares weekly limits only. If OpenAI Codex reports 87% used, its row shows `13` under `remainingPercent`. It skips figures from earlier model replies.

The SDK call rejects if you cancel it or Atomic can't read the saved accounts. A problem with one provider appears in that account's result without rejecting the whole report.
