---
title: "Authenticate a provider"
sidebarTitle: "Authenticate a provider"
description: "Connect Atomic to a model provider using interactive /login, the CLI auth command, or an API key."
---

This guide connects Atomic to a model provider so you can select models and run prompts. To configure local `llama.cpp` models or cloud gateways such as Bedrock, Vertex AI, and Azure, see [Model providers](/providers) or [Local models with llama.cpp](/llama-cpp).

## Before you begin

Complete [Install Atomic](/getting-started/installation) so `atomic --version` works in your terminal.

## Choose a sign-in method

Pick the authentication method that fits your setup:

| Goal | Command or action |
| --- | --- |
| Sign in with a subscription or account inside Atomic | Run `/login` in interactive mode |
| Sign in from a terminal, SSH session, or setup script | Run `atomic auth login PROVIDER_ID` |
| Use an API key for the current shell only | Export the provider's environment variable (for example `ANTHROPIC_API_KEY`) |
| Save an API key for all future sessions | Run `/login` and choose **Use an API key**, or run `atomic auth login PROVIDER_ID --api-key` |
| Connect Bedrock, Vertex AI, Azure, or local `llama.cpp` | See [Model providers](/providers) or [Local models with llama.cpp](/llama-cpp) |

Replace `PROVIDER_ID` with a provider ID such as `anthropic`, `openai`, `openai-codex`, or `openrouter`.

<Tabs>
  <Tab title="Interactive /login">
    Start Atomic:

    ```bash
    atomic
    ```

    Then, at the Atomic prompt, run:

    ```text
    /login
    ```

    Choose **Use a subscription** (for subscriptions and OAuth accounts) or **Use an API key**, then select your provider. Supported subscription and account logins include Anthropic (Claude Pro/Max), OpenAI (Sign in with ChatGPT), OpenAI Codex (ChatGPT Plus/Pro), GitHub Copilot, OpenRouter, Kimi Code, Meta, and xAI.

    To jump straight to a provider, pass its ID:

    - `/login anthropic`: sign in with Claude Pro/Max or save an Anthropic API key.
    - `/login openai`: sign in with ChatGPT or save an API key for OpenAI's Responses API.
    - `/login openai-codex`: sign in with ChatGPT Plus/Pro (Codex).
    - `/login openrouter`: sign in with an OpenRouter account or save an OpenRouter API key.

    <Tip>
    **Remote or SSH sessions:** If your browser can't reach Atomic's local callback port, copy the final redirect URL (or authorization code) from your browser and paste it into the login prompt. Choosing Amazon Bedrock inside `/login` opens a guided Bedrock setup dialog instead of an API-key prompt.
    </Tip>
  </Tab>

  <Tab title="Shell (atomic auth login)">
    Sign in without starting an interactive session:

    ```bash
    atomic auth login anthropic
    ```

    - Pass `--no-browser` on SSH or headless machines to use a non-browser flow such as a device code.
    - Pass `--api-key` to enter and save an API key without echoing it to the terminal.

    See [Credential commands](/reference/cli#credential-commands) for `atomic auth check`, `atomic auth logout`, and scripting options.
  </Tab>

  <Tab title="API key">
    Export a provider environment variable before starting Atomic:

    ```bash
    export ANTHROPIC_API_KEY="API_KEY"
    atomic
    ```

    Replace the following:

    - `API_KEY`: your Anthropic API key.

    To save an API key across shells instead, run `/login`, choose **Use an API key**, and pick a provider. Atomic saves stored keys and OAuth tokens in `~/.atomic/agent/auth.json` with owner-only `0600` permissions.

    See [Model providers](/providers) for every provider's environment variable name and cloud setup (Amazon Bedrock, Google Vertex AI, Azure, and NVIDIA NIM).
  </Tab>
</Tabs>

## Verify authentication

Confirm that Atomic detects your credentials and can reach the provider:

<Steps>
  <Step title="Check configured credentials and models">
    From your shell, verify readiness without opening a session:

    ```bash
    atomic auth check --provider PROVIDER_ID
    ```

    Replace the following:

    - `PROVIDER_ID`: the provider ID you configured, for example `anthropic` or `openai`.

    The command prints `ready` and exits `0` when credentials are valid.

    Inside Atomic, run `/model` and confirm that your provider's models appear with an active selection marked.
  </Step>
  <Step title="Send a short test prompt">
    Select a model and send a short prompt:

    ```text
    Reply with hello.
    ```

    A listed model or stored credential doesn't test live network access or account quota. A completed reply confirms end-to-end access.
  </Step>
</Steps>

## How `/login` and `/logout` work

The interactive authentication commands follow these rules:

- **Bare `/login`:** Opens **Select authentication method:** with **Use a subscription** and **Use an API key**.
- **Provider `/login PROVIDER_ID`:** Jumps straight to sign-in when the provider supports only one method, opens the method chooser when both OAuth and API key exist, or pre-fills the provider search filter otherwise. For OAuth providers that aren't subscription plans (such as OpenRouter), the chooser labels the OAuth option **Use an account** instead of **Use a subscription**, and provider lists label it **account**.
- **Status indicators:** Provider status shows whether credentials exist (`auth.json`, an environment variable, `--api-key`, or `models.json`); it doesn't test live connectivity.
- **Cancel safely:** Press `Esc` or `Ctrl+C` to cancel a sign-in and return to the previous menu without changing saved credentials.
- **Sign out:** Run `/logout [PROVIDER_ID]` (or `atomic auth logout PROVIDER_ID`) to remove credentials stored in `~/.atomic/agent/auth.json` (and legacy `~/.pi/agent/auth.json`). Signing out never clears environment variables, `--api-key` flags, or `models.json` entries.

## Troubleshoot authentication

Check these common causes if sign-in fails or models don't appear:

- **`/model` shows no models:** Confirm you finished `/login` or exported the provider's environment variable in the same shell. Run `atomic auth check --provider PROVIDER_ID --json` to see whether Atomic detects the credential and the `reason` if it isn't ready.
- **Browser callback fails over SSH or remote host:** Pass `--no-browser` to `atomic auth login PROVIDER_ID`, or paste the browser's final redirect URL into the `/login` prompt.
- **Provider still appears signed in after `/logout`:** Check whether the provider's API-key environment variable is set in your shell without printing its value (for example `test -n "$ANTHROPIC_API_KEY" && echo set` on macOS and Linux, or `Test-Path Env:ANTHROPIC_API_KEY` in Windows PowerShell) and check `~/.atomic/agent/models.json`. `/logout` removes only saved entries in `auth.json`.

## Next steps

Continue to [Run your first session](/getting-started/first-session), or see [Choose a model](/models/choose-a-model) to compare providers and configure model cycling.
