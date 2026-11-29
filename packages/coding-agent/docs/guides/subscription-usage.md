---
title: "Check subscription usage"
sidebarTitle: "Subscription usage"
description: "See how much of your AI subscriptions you have used and when the limits reset."
---

Type `/usage` to see your signed-in subscription accounts while a reply keeps running. API-key accounts do not appear. Each account shows how much of its allowance you have used and when it resets. If Atomic has no figures yet, the account says **Not available**.

```text
Subscription usage

  Anthropic account 2 · anthropic-2
  Weekly (7 d)  ████░░░░░░░░     37% used  Resets in 3 d 20 h · Wed 1:00 PM

  OpenAI Codex · openai-codex
  Not available

  Esc close  r refresh
```

New figures can appear while the panel is open. Atomic remembers the last figures it received. If a window has reset since then, it shows `0% used` without guessing the next reset time. Times are local.

Press `r` to check again or `Esc` to close. When the panel shows `↑ ↓ scroll`, use the arrow keys or mouse wheel. The **Fullscreen scrollbar** setting applies to the panel and the chat. Checking usage never spends reset credits. For this chat’s token counts and costs, use `/session` instead.

## Check from a script

```bash
atomic usage
atomic usage --json
```

The first command prints a readable report. The second prints one JSON object. Both list all configured accounts, including API keys, without starting a chat. Add `--offline` to check without contacting providers. If there are no accounts, the JSON report is `{"accounts":[]}`. An [RPC client](/rpc/protocol#get_usage) can read the same report from an open session.

```json
{
  "accounts": [
    {
      "provider": "openai-codex",
      "name": "OpenAI Codex",
      "current": true,
      "status": "ready",
      "availability": "available",
      "source": "stored",
      "observedAt": "2026-11-28T16:30:00.000Z",
      "windows": [
        { "label": "Weekly", "usedPercent": 87, "durationSeconds": 604800, "resetsAt": "2026-11-30T17:16:00.000Z" }
      ]
    }
  ]
}
```

### JSON and SDK contract

The CLI, RPC, SDK, and extension reports use the same account fields. They never include credentials or raw provider replies.

| Field | Meaning |
| --- | --- |
| `provider`, `name`, `current` | The account ID, display name, and whether it is selected. |
| `availability` | `"available"` or `"unavailable"`. An API-key account can be available without any subscription windows. |
| `status` | The outcome of the check: `"ready"`, `"unavailable"`, or `"failed"`. A report can contain all three. |
| `observedAt` | When Atomic learned these figures, in UTC. Check it if you need to know how old the figures are. |
| `source` | `"live"` for a provider check, `"recent_response"` for a reply used as a fallback, `"last_request"` for figures from the last OpenAI API request, or `"stored"` for the last saved figures. |
| `windows` | The limits the provider reported. An unknown length (`durationSeconds`) or reset time (`resetsAt`) is `null`. |
| `plan`, `credits`, `resetCredits`, `extraUsage`, `creditCap`, `unlimitedWindows`, `rateLimits` | More details when the provider reports them. `rateLimits` are request or token limits, not subscription windows. |
| `reason`, `message` | Additional details for scripts that need them. |

## Check from the SDK

```typescript
import { getSubscriptionUsage } from "@bastani/atomic";

const { accounts } = await getSubscriptionUsage({ accounts: ["openai-codex"] });
for (const account of accounts) {
  if (account.status === "ready") console.log(account.name, account.windows);
}
```

Omit `accounts` to check all configured accounts. Pass `maxAgeMs: 0` to check again instead of reusing a recent provider check. Extensions can call `ctx.getSubscriptionUsage()` for the accounts in their session.
