---
title: "Check subscription usage"
sidebarTitle: "Subscription usage"
description: "See how much of your AI subscriptions you have used, when limits reset, and where to adjust ChatGPT app limits."
---

Use this guide if you sign in to one or more subscription providers. It tells you how to see your remaining allowances, reset times, and limit notices. You can see them in a chat, from the terminal, or from the TypeScript SDK. To see token counts and costs for the current conversation, run `/session`.

## Before you begin

- Install Atomic, and sign in to a minimum of one supported subscription provider with `/login` or `atomic auth login`. See [Subscriptions](/providers#subscriptions).

## Check usage during a session

To see how much of the allowance you used on each signed-in subscription, and when it resets, run `/usage` in a chat. It does not stop an active reply. The following example shows the interactive panel:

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

A usage check never uses reset credits, and it does not count toward your subscription allowance.

## Read the usage panel

The `/usage` panel shows the accounts with the highest usage first, and it updates live:

- **The most urgent accounts are first.** The order is:
  1. Accounts that are at a usage limit.
  2. Accounts with the highest usage percentage.
  3. Accounts with unlimited allowances, or allowances that are not a percentage.
  4. Accounts that have no figures yet.

  When two accounts have the same position, the account that is active in the current chat is first. The other accounts follow in alphabetical order.
- **Color, plain-text warnings, and unlimited plans.** Each metered bar shows the percentage that you used, and the time until it resets. Bars change color at 80% and again at 95%. When color is off, `!` marks 80% or more, and `!!` marks 95% or more and limits that you reached. Unlimited allowances, such as unlimited GitHub Copilot Chat, Completions, or Premium requests, show as **Unlimited** instead of a percentage bar.
- **Live updates across sessions and restarts.** While `/usage` is open, it shows updated figures automatically, also when only a subagent used the account. Atomic keeps the latest figures across restarts. After the reset time of a limit, Atomic shows `0% used` instead of old numbers.
- **Keyboard shortcuts.**
  - `↑` and `↓`: scroll one line.
  - `PgUp` and `PgDn`: scroll one page.
  - `Home` and `End`: go to the top or the bottom.
  - `m`: when the footer shows `m manage usage`, open **Manage usage** in your browser.
  - `r`: refresh the live figures.
  - `Esc` or `Ctrl+C`: close the panel. An active reply does not stop.

## Supported accounts

`/usage` checks your signed-in subscription accounts on the providers in the following table. It also checks the additional account aliases that you configure:

| Provider | What Atomic checks | Supported sign-in methods |
| --- | --- | --- |
| **Anthropic (Claude)** | 5-hour session, weekly, per-model weekly, and extra usage | Claude subscription sign-in (`/login anthropic`), setup token (`sk-ant-oat…`), or `ANTHROPIC_OAUTH_TOKEN` |
| **OpenAI Codex** | 5-hour session, weekly, additional limits, and credits | ChatGPT Codex sign-in (`/login openai-codex`) |
| **OpenAI (Sign in with ChatGPT)** | Limit-reached status and a link to the ChatGPT usage settings, and the usage figures that OpenAI returns on responses | Sign in with ChatGPT (`/login openai`) |
| **GitHub Copilot** | Monthly premium requests, chat, and completions | GitHub Copilot sign-in (`/login github-copilot`), GitHub token saved through `/login`, or `COPILOT_GITHUB_TOKEN` (personal, organization, or business accounts on `github.com`) |
| **Kimi For Coding** | 5-hour session, weekly, and monthly total quota | Kimi Code sign-in (`/login kimi-coding`), saved Kimi API key, or `KIMI_API_KEY` |
| **Z.AI and Z.AI Coding CN** | 5-hour session, weekly, and monthly Model Context Protocol (MCP) tool call limits | Saved API key (`/login zai` or `/login zai-coding-cn`), `ZAI_API_KEY`, or `ZAI_CODING_CN_API_KEY` |
| **xAI (Grok)** | Weekly and monthly plan usage | Grok/X subscription sign-in (`/login xai`) |
| **OpenRouter** | Spending cap and daily, weekly, and monthly totals | OpenRouter account sign-in (`/login openrouter`) |

<Note>
Pay-per-token API keys bill for each token, not against a subscription allowance. Examples are an OpenAI API key, an Anthropic `sk-ant-api…` key, or a custom proxy key in `models.json`. For this reason, they do not show in `/usage`. GitHub Enterprise hosts, custom proxy URLs, and short-lived exchanged Copilot session tokens (`tid=…`) show as **Not available**. As a result, Atomic never sends private or enterprise tokens to the wrong host.
</Note>

## Several logins to one account

If you sign in to the same account more than one time, `/usage` shows it one time. For example, you can use the same ChatGPT account through Codex and through Sign in with ChatGPT. Or you can use the same Claude account on two machines.

The row has the name of the login whose figures it shows. Your other logins to that account show in **Same account as**.

Atomic uses one row for logins that agree with one of these conditions:

- They sign in to the same Claude account.
- They sign in to the same ChatGPT user and workspace. Codex and Sign in with ChatGPT count as one.
- They sign in to the same GitHub user for Copilot.
- They use sign-in tokens that name the same user.
- They use the exact same key.

Logins to one account also share its latest figures, also across machines that share session storage. For example, a Sign in with ChatGPT login shows the quota that a Codex login checked last.

If Atomic cannot match logins, they stay separate. For example, two different OpenRouter keys each have their own limit, so each key has its own row. Older logins that have no recorded account ID yet move to the row of their account after their next refresh or usage check.

If a Claude login cannot read usage, for example a setup token, its row shows **Not available**. The row has a link to [Claude Settings → Usage](https://claude.ai/settings/usage). To open it, press `m`.

## When a ChatGPT plan reaches its limit

You can sign in to OpenAI with **Sign in with ChatGPT** (`/login openai`). Then OpenAI manages your plan allowance and the limits for each app in [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage). It does not use a live percentage meter.

Atomic does these actions for each ChatGPT limit state:

- **Normal state:** Atomic shows a link to **ChatGPT Settings → Usage**. There, you can see your allowance, or change the limit that you gave Atomic, at any time.
- **Usage limit reached:** A request can fail because you reached the limit of your ChatGPT plan or of the app.
  - Then Atomic shows a **Usage limit reached** notice in the chat. It keeps that state in `/usage`, `atomic usage`, remote procedure call (RPC), and the SDK. This also applies after a restart, or when a subagent reached the limit.
  - The limit can be a limit for one app, not for your full ChatGPT plan. For this reason, Atomic does not guess a reset time.
  - To open [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage), click **Manage usage**, or press `m` in `/usage`.
- **Workspace limits:** On a ChatGPT Business plan, your workspace administrator can control the limits for each user. Then Atomic shows a notice that tells you to speak to your workspace administrator at `admin.openai.com`. It does not send you to personal settings.
- **Automatic recovery:** When a later request on that account is successful, Atomic clears the stored **Usage limit reached** status automatically. For example, this occurs after you increase the app limit, or after your window resets.

## Check from a script or terminal

To check usage without starting an interactive session, run `atomic usage` from your shell:

```bash
atomic usage
atomic usage --json
```

`atomic usage` shows a summary for people to read, and `atomic usage --json` shows one JSON object. Both check all configured accounts, also pay-per-token API keys.

- To read the latest saved figures and not connect to a provider, add `--offline`.
- If no accounts are configured, `atomic usage --json` shows `{"accounts":[]}`.
- An [RPC client](/rpc/protocol#get_usage) gets the same report from an open session.

To make sure that the JSON report parses correctly, run `atomic usage --json`. The following example shows the output structure:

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

The following table describes all fields on each account entry:

| Field | Description |
| --- | --- |
| `provider`, `name`, `current` | The account ID, display name, and whether it is the active provider. |
| `availability` | `"available"` when Atomic has usage figures, a stored limit-reached state, or a configured pay-per-token API key. Otherwise, `"unavailable"`. |
| `status` | The result of the check: `"ready"`, `"unavailable"`, or `"failed"`. One report can include accounts in all three states. |
| `observedAt` | The last time that Atomic recorded figures or a confirmed status change for this account, in Coordinated Universal Time (UTC). Not present when Atomic never recorded an observation for the account. |
| `source` | The source of the data: `"live"` (a new provider check), `"recent_response"` (a fallback from a recent model response), `"last_request"` (from the latest OpenAI response), or `"stored"` (saved in local or shared session storage). |
| `windows` | The usage windows that the provider reports for the account (`label`, `usedPercent`, `durationSeconds`, `resetsAt`). Unknown lengths or reset times are `null`. |
| `limitReached` | Present when a ChatGPT plan-sharing account is at a usage limit. It has `code`. When you can manage the limit yourself at `https://chatgpt.com/settings/usage`, it also has `actionLabel` and `actionUrl`. Atomic clears it automatically after a later request is successful. |
| `usageUrl` | A link to the usage page of the provider: the ChatGPT page (`https://chatgpt.com/settings/usage`) for personal ChatGPT plans, or the Claude page for a Claude login that cannot read usage. Not present when only a workspace administrator can change the limit. |
| `usageAccount` | The ID that all logins to the same account share. Reports list each login separately. To show each account one time, group by this field. |
| `plan`, `credits`, `resetCredits`, `extraUsage`, `creditCap`, `unlimitedWindows`, `rateLimits` | Extra details that specific providers report. `rateLimits` are capacity headers for each request or each minute, not subscription windows. |
| `reason`, `message` | A reason code for programs and an explanation for people. Present when an account is unavailable or failed, or when it shows a fallback. |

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

Use these options:

- `accounts: ["github-copilot", "openai"]`: check only specific providers.
- `maxAgeMs: 0`: do not use the 60-second cache.
- `signal`: cancel the check.

Extensions can call `ctx.getSubscriptionUsage()` for the accounts in their session.

## Troubleshoot subscription usage {#troubleshooting}

Use these checks when subscription usage is missing or not as you expect:

- **An account does not show in `/usage`:** Pay-per-token API keys, such as `OPENAI_API_KEY` or an Anthropic `sk-ant-api…` key, have no subscription quotas. For this reason, `/usage` hides them. To make sure that Atomic finds the configured key, run `atomic usage` from the shell.
- **An account shows `Not available`:** GitHub Enterprise hosts, custom proxy URLs, short-lived Copilot session tokens (`tid=…`), and Claude setup tokens cannot query the subscription usage endpoints. When the footer shows `m manage usage`, press `m` to open the usage page of the provider in your browser.
- **Two logins to the same account show as separate rows:** Press `r` in `/usage`, or run `atomic usage`. Then both logins refresh and record their account identity. Two different OpenRouter keys always stay separate, because each key has its own limit.
- **`/usage` shows older figures after a session ends:** Atomic waits a maximum of 5 seconds until the latest usage figures of the session are saved.
  - When the session storage needs more time, Atomic stops the wait. Then `/usage` can show the previous figures until the next model response for that account records new figures.
  - In [debug mode](/development#debugging), Atomic records each stopped wait as a `usage-not-saved` event in the `storage` area of `atomic-debug.log`. Programs that use the SDK also get the process warning `ATOMIC_USAGE_NOT_SAVED`.
  - If this occurs frequently, run `atomic storage status` to make sure that the storage answers.

## Next steps

<Columns cols={2}>
  <Card title="Connect model providers" href="/providers">
    Sign in with subscriptions, save API keys, or configure additional providers.
  </Card>
  <Card title="Choose a model" href="/models/choose-a-model">
    Change the model, or configure `fallbackModels`, when a subscription reaches its limit.
  </Card>
</Columns>
