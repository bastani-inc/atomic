---
title: "Check subscription usage"
sidebarTitle: "Subscription usage"
description: "See how much of your AI subscriptions you have used, when limits reset, and where to adjust ChatGPT app limits."
---

Use this guide if you sign in to one or more subscription providers and want to check remaining allowances, reset times, and limit notices from inside a chat, from the terminal, or from the TypeScript SDK. To view token counts and costs for the current conversation instead of subscription quotas, run `/session`.

## Before you begin

- Install Atomic and sign in to at least one supported subscription provider with `/login` or `atomic auth login` (see [Subscriptions](/providers#subscriptions)).

## Check usage during a session

Run `/usage` during any chat to check how much of each signed-in subscription's allowance you've used and when it resets, without interrupting an active reply. The following example shows the interactive panel:

```text
Subscription usage

  OpenAI · openai
    Usage limit reached
    Your ChatGPT plan or app usage limit has been reached.
    Manage usage: chatgpt.com/settings/usage

  Anthropic account 2 · anthropic-2
    Session (5h)  ███████████░  96% used  Resets in 1h 12m

    Weekly (7d)   ████████░░░░  71% used  Resets in 3d 20h

  GitHub Copilot · github-copilot
    Premium requests  ███████░░░░░  60% used  Resets in 14d 6h

  Z.AI · zai
    Session (5h)  ██░░░░░░░░░░  16% used  Resets in 4h 12m

    Weekly (7d)   █░░░░░░░░░░░  4% used   Resets in 6d 18h

  ↑↓ scroll · m manage usage · r refresh · esc cancel
```

Checking usage never spends reset credits or counts toward your subscription allowance.

## Read the usage panel

The `/usage` panel highlights your highest-usage accounts first and updates live:

- **Most urgent accounts appear first.** Accounts that have hit a usage limit appear at the top, followed by accounts with the highest usage percentage, then accounts with unlimited or non-percentage allowances. When two accounts tie, the account active in the current chat comes first, then the rest alphabetically. Accounts with no figures yet appear last.
- **Color, plain-text warnings, and unlimited plans.** Each metered bar shows the percentage used and how long until it resets. Bars highlight at 80% and again at 95%. When color is turned off, `!` marks 80% or more and `!!` marks 95% or more (as well as reached limits). Unlimited allowances (such as unlimited GitHub Copilot Chat, Completions, or Premium requests) appear as **Unlimited** instead of a percentage bar.
- **Live updates across sessions and restarts.** Updated figures appear automatically while `/usage` is open, even when only a subagent used the account. Atomic stores the latest figures across restarts. After a limit's reset time passes, Atomic shows `0% used` instead of outdated numbers.
- **Keyboard shortcuts.** Use `↑` and `↓` to scroll a line, `PgUp` and `PgDn` to scroll a page, and `Home` and `End` to jump to the top or bottom. When the footer shows `m manage usage`, press `m` to open **Manage usage** in your browser. Press `r` to refresh live figures, or press `Esc` or `Ctrl+C` to close the panel without stopping an active reply.

## Supported accounts

`/usage` checks your signed-in subscription accounts across the providers listed in the following table (including additional account aliases you configure):

| Provider | What Atomic checks | Supported sign-in methods |
| --- | --- | --- |
| **Anthropic (Claude)** | 5-hour session, weekly, per-model weekly, and extra usage | Claude subscription sign-in (`/login anthropic`), setup token (`sk-ant-oat…`), or `ANTHROPIC_OAUTH_TOKEN` |
| **OpenAI Codex** | 5-hour session, weekly, additional limits, and credits | ChatGPT Codex sign-in (`/login openai-codex`) |
| **OpenAI (Sign in with ChatGPT)** | Limit-reached status and link to ChatGPT usage settings (plus any usage figures OpenAI returns on responses) | Sign in with ChatGPT (`/login openai`) |
| **GitHub Copilot** | Monthly premium requests, chat, and completions | GitHub Copilot sign-in (`/login github-copilot`), GitHub token saved through `/login`, or `COPILOT_GITHUB_TOKEN` (personal, organization, or business accounts on `github.com`) |
| **Kimi For Coding** | 5-hour session, weekly, and monthly total quota | Kimi Code sign-in (`/login kimi-coding`), saved Kimi API key, or `KIMI_API_KEY` |
| **Z.AI and Z.AI Coding CN** | 5-hour session, weekly, and monthly Model Context Protocol (MCP) tool call limits | Saved API key (`/login zai` or `/login zai-coding-cn`), `ZAI_API_KEY`, or `ZAI_CODING_CN_API_KEY` |
| **xAI (Grok)** | Weekly and monthly plan usage | Grok/X subscription sign-in (`/login xai`) |
| **OpenRouter** | Spending cap and daily, weekly, and monthly totals | OpenRouter account sign-in (`/login openrouter`) |

<Note>
Pay-per-token API keys (such as an OpenAI API key, an Anthropic `sk-ant-api…` key, or a custom proxy key in `models.json`) bill per token rather than against a subscription allowance, so they don't appear in `/usage`. GitHub Enterprise hosts, custom proxy URLs, and short-lived exchanged Copilot session tokens (`tid=…`) show as **Not available** so Atomic never sends private or enterprise tokens to the wrong host.
</Note>

## Several logins to one account

If you sign in to the same account more than once, `/usage` shows it once. For example, you might use the same ChatGPT account through both Codex and Sign in with ChatGPT, or the same Claude account on two machines.

The row takes its name from the login whose figures it shows. Your other logins to that account appear under **Same account as**.

Atomic treats logins as the same account when they meet any of these conditions:

- Sign in to the same Claude account.
- Sign in to the same ChatGPT user and workspace (Codex and Sign in with ChatGPT count as one).
- Sign in to the same GitHub user for Copilot.
- Use sign-in tokens that name the same user.
- Use the exact same key.

Logins to one account also share its latest figures, even across machines that share session storage. For example, a Sign in with ChatGPT login shows the quota a Codex login last checked.

Logins Atomic can't match stay separate. For example, two different OpenRouter keys each have their own limit, so each gets its own row. Older logins that haven't recorded an account ID yet join their account's row after their next refresh or usage check.

If a Claude login can't read usage (for example, a setup token), its row shows **Not available** and links to [Claude Settings → Usage](https://claude.ai/settings/usage). Press `m` to open it.

## When a ChatGPT plan reaches its limit

When you sign in to OpenAI with **Sign in with ChatGPT** (`/login openai`), OpenAI manages your plan allowance and per-app limits in [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage) rather than through a live percentage meter.

Atomic handles each ChatGPT limit state as follows:

- **Normal state:** Atomic displays a link to **ChatGPT Settings → Usage** so you can check your allowance or adjust the limit you gave Atomic at any time.
- **Usage limit reached:** If a request fails because your ChatGPT plan or per-app limit was reached, Atomic displays a **Usage limit reached** notice in the chat and stores that state in `/usage`, `atomic usage`, remote procedure call (RPC), and the SDK—even after a restart or if a subagent hit the limit. Because the limit might be an app-specific cap rather than your entire ChatGPT plan, Atomic doesn't guess a reset time. Click **Manage usage** or press `m` inside `/usage` to open [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage).
- **Workspace limits:** On a ChatGPT Business plan where your workspace administrator controls per-user limits, Atomic displays a notice directing you to contact your workspace administrator at `admin.openai.com` instead of sending you to personal settings.
- **Automatic recovery:** After a subsequent request on that account succeeds (for example after you raise the app limit or your window resets), Atomic clears the stored **Usage limit reached** status automatically.

## Check from a script or terminal

To check usage without starting an interactive session, run `atomic usage` from your shell:

```bash
atomic usage
atomic usage --json
```

`atomic usage` prints a human-readable summary, and `atomic usage --json` prints one JSON object. Both check every configured account (including pay-per-token API keys). Add `--offline` to read the latest saved figures without contacting any provider. If no accounts are configured, `atomic usage --json` outputs `{"accounts":[]}`. An [RPC client](/rpc/protocol#get_usage) returns the same report from an open session.

Confirm that the JSON report parses cleanly by running `atomic usage --json`. The following example shows the output structure:

```json
{
  "accounts": [
    {
      "provider": "openai",
      "name": "OpenAI",
      "current": true,
      "status": "ready",
      "availability": "available",
      "source": "stored",
      "observedAt": "2026-11-29T16:30:00.000Z",
      "windows": [],
      "limitReached": {
        "code": "subscription_sharing_usage_limit_exceeded",
        "actionLabel": "Manage usage",
        "actionUrl": "https://chatgpt.com/settings/usage"
      },
      "usageUrl": "https://chatgpt.com/settings/usage"
    },
    {
      "provider": "openai-codex",
      "name": "OpenAI Codex",
      "current": false,
      "status": "ready",
      "availability": "available",
      "source": "stored",
      "observedAt": "2026-11-28T16:30:00.000Z",
      "windows": [
        {
          "label": "Weekly",
          "usedPercent": 87,
          "durationSeconds": 604800,
          "resetsAt": "2026-11-30T17:16:00.000Z"
        }
      ]
    }
  ]
}
```

### JSON, RPC, and SDK report fields

The CLI (`atomic usage --json`), RPC (`get_usage`), SDK (`getSubscriptionUsage()`), and extension (`ctx.getSubscriptionUsage()`) reports all use the same account fields. Reports never include credentials or raw provider error bodies.

The following table describes every field on each account entry:

| Field | Description |
| --- | --- |
| `provider`, `name`, `current` | The account ID, display name, and whether it is the active provider. |
| `availability` | `"available"` when Atomic has usage figures, a stored limit-reached state, or a configured pay-per-token API key; `"unavailable"` otherwise. |
| `status` | How the check finished: `"ready"`, `"unavailable"`, or `"failed"`. A single report can include accounts in all three states. |
| `observedAt` | When Atomic last recorded figures or a confirmed status change for this account, in Coordinated Universal Time (UTC). Omitted when Atomic has never recorded an observation for the account. |
| `source` | Where the data came from: `"live"` (fresh provider check), `"recent_response"` (fallback from a recent model response), `"last_request"` (observed on the latest OpenAI response), or `"stored"` (saved in local or shared session storage). |
| `windows` | The usage windows reported for the account (`label`, `usedPercent`, `durationSeconds`, `resetsAt`). Unknown lengths or reset times are `null`. |
| `limitReached` | Present when a ChatGPT plan-sharing account hit a usage limit (`code`, plus `actionLabel` and `actionUrl` when self-service management is available at `https://chatgpt.com/settings/usage`). Cleared automatically after a subsequent request succeeds. |
| `usageUrl` | Link to the provider's usage page: ChatGPT's (`https://chatgpt.com/settings/usage`) for personal ChatGPT plans, or Claude's for a Claude login that can't read usage. Omitted when only a workspace administrator can change the limit. |
| `usageAccount` | ID shared by every login to the same account. Reports list each login separately; group by this field to show each account once. |
| `plan`, `credits`, `resetCredits`, `extraUsage`, `creditCap`, `unlimitedWindows`, `rateLimits` | Extra details reported by specific providers. `rateLimits` are per-request or per-minute capacity headers, not subscription windows. |
| `reason`, `message` | Machine-readable reason code and human-readable explanation when an account is unavailable, failed, or showing a fallback. |

## Check from the SDK

To read subscription usage from TypeScript, import `getSubscriptionUsage` from `@bastani/atomic`:

```typescript
import { getSubscriptionUsage } from "@bastani/atomic";

const { accounts } = await getSubscriptionUsage();
for (const account of accounts) {
  if (account.status === "ready" && account.limitReached) {
    const { actionLabel, actionUrl } = account.limitReached;
    const action = actionUrl ? ` (${actionLabel}: ${actionUrl})` : "";
    console.log(`${account.name}: usage limit reached${action}`);
    continue;
  }
  if (account.status === "ready") {
    for (const window of account.windows) {
      const pct = `${window.usedPercent}% used`;
      console.log(`${account.name}: ${window.label} — ${pct}`);
    }
  }
}
```

Pass `accounts: ["github-copilot", "openai"]` to check only specific providers, `maxAgeMs: 0` to bypass the 60-second cache, or `signal` to cancel. Extensions can call `ctx.getSubscriptionUsage()` for the accounts in their session.

## Troubleshoot subscription usage {#troubleshooting}

Use the following checks when subscription usage looks missing or unexpected:

- **An account doesn't appear in `/usage`:** Pay-per-token API keys (such as `OPENAI_API_KEY` or an Anthropic `sk-ant-api…` key) don't have subscription quotas, so `/usage` hides them. Run `atomic usage` from the shell to confirm whether Atomic detects the configured key.
- **An account shows `Not available`:** GitHub Enterprise hosts, custom proxy URLs, short-lived Copilot session tokens (`tid=…`), and Claude setup tokens can't query subscription usage endpoints. When `m manage usage` appears in the footer, press `m` to open the provider's usage page in your browser.
- **Two logins to the same account appear as separate rows:** Press `r` inside `/usage` (or run `atomic usage`) so both logins refresh and record their account identity. Two distinct OpenRouter keys always stay separate because each key has its own limit.
- **`/usage` shows older figures after a session ends:** Atomic waits up to 5 seconds for the session's latest usage figures to save. When the session storage takes longer, Atomic stops waiting, and `/usage` might show the previous figures until the next model response for that account records new ones. In [debug mode](/development#debugging), Atomic records each time it stops waiting as a `usage-not-saved` event in the `storage` area of `atomic-debug.log`. Programs that use the SDK also get the process warning `ATOMIC_USAGE_NOT_SAVED`. If it happens often, run `atomic storage status` to check that the storage answers.

## Next steps

<Columns cols={2}>
  <Card title="Connect model providers" href="/providers">
    Sign in with subscriptions, store API keys, or configure additional providers.
  </Card>
  <Card title="Choose a model" href="/models/choose-a-model">
    Switch models or configure `fallbackModels` when a subscription reaches its limit.
  </Card>
</Columns>
