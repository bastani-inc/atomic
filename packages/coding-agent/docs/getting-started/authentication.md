---
title: "Authenticate a provider"
sidebarTitle: "Authenticate a provider"
description: "Connect Atomic to a model provider using interactive /login, the CLI auth command, or an API key."
---

Use this guide to connect Atomic to a model provider. Then you can select models and run prompts. For cloud gateways such as Bedrock, Vertex AI, and Azure, see [Model providers](/providers). For local models, see [Local models with llama.cpp](/llama-cpp).

## Before you begin

Complete [Install Atomic](/getting-started/installation). Make sure that `atomic --version` works in your terminal.

## Choose a sign-in method

Select the authentication method for your configuration:

| Goal | Command or action |
| --- | --- |
| Sign in with a subscription or an account in Atomic | Run `/login` in interactive mode. |
| Sign in from a terminal, an SSH session, or a setup script | Run `atomic auth login PROVIDER_ID`. |
| Use an API key only in the current shell | Export the environment variable of the provider, for example `ANTHROPIC_API_KEY`. |
| Save an API key for all future sessions | Run `/login` and select **Use an API key**. You can also run `atomic auth login PROVIDER_ID --api-key`. |
| Connect Bedrock, Vertex AI, Azure, or local `llama.cpp` | See [Model providers](/providers) or [Local models with llama.cpp](/llama-cpp). |

Replace `PROVIDER_ID` with a provider ID such as `anthropic`, `openai`, `openai-codex`, or `openrouter`.

<Tabs>
  <Tab title="Interactive /login">
    Start Atomic:

    ```bash
    atomic
    ```

    At the Atomic prompt, run this command:

    ```text
    /login
    ```

    Select **Use a subscription** for subscriptions and OAuth accounts, or select **Use an API key**. Then select your provider. You can sign in with these subscriptions and accounts:

    - Anthropic (Claude Pro/Max)
    - OpenAI (Sign in with ChatGPT)
    - OpenAI Codex (ChatGPT Plus/Pro)
    - GitHub Copilot
    - OpenRouter
    - Kimi Code
    - Meta
    - xAI

    To go directly to a provider, give its ID:

    - `/login anthropic`: sign in with Claude Pro/Max, or save an Anthropic API key.
    - `/login openai`: sign in with ChatGPT, or save an API key for the OpenAI Responses API.
    - `/login openai-codex`: sign in with ChatGPT Plus/Pro (Codex).
    - `/login openrouter`: sign in with an OpenRouter account, or save an OpenRouter API key.

    <Tip>
    **Remote or SSH sessions:** Your browser can be unable to connect to the local callback port of Atomic. In this case, copy the final redirect URL or the authorization code from your browser. Then paste it into the login prompt. If you select Amazon Bedrock in `/login`, a guided Bedrock setup dialog opens, not an API-key prompt.
    </Tip>
  </Tab>

  <Tab title="Shell (atomic auth login)">
    To sign in without an interactive session, run this command:

    ```bash
    atomic auth login anthropic
    ```

    You can add these options:

    - `--no-browser`: uses a flow with no browser, such as a device code. Use it on SSH or headless machines.
    - `--api-key`: lets you enter an API key and saves it. The terminal does not show the key.

    For `atomic auth check`, `atomic auth logout`, and options for scripts, see [Credential commands](/reference/cli#credential-commands).
  </Tab>

  <Tab title="API key">
    Before you start Atomic, export the environment variable of the provider:

    ```bash
    export ANTHROPIC_API_KEY="API_KEY"
    atomic
    ```

    Replace the following:

    - `API_KEY`: your Anthropic API key.

    To save an API key for all shells, run `/login`, select **Use an API key**, and select a provider. Atomic saves stored keys and OAuth tokens in `~/.atomic/agent/auth.json`. Only the owner can read and write this file (`0600` permissions).

    For the environment variable name of each provider and the cloud configurations (Amazon Bedrock, Google Vertex AI, Azure, and NVIDIA NIM), see [Model providers](/providers).
  </Tab>
</Tabs>

## Verify authentication

Do these steps to make sure that Atomic finds your credentials and can connect to the provider:

<Steps>
  <Step title="Check the credentials and models">
    To check the credentials from your shell without a session, run this command:

    ```bash
    atomic auth check --provider PROVIDER_ID
    ```

    Replace the following:

    - `PROVIDER_ID`: the provider ID that you configured, for example `anthropic` or `openai`.

    When the credentials are valid, the command shows `ready` and exits with `0`.

    In Atomic, run `/model`. Make sure that the models of your provider appear, and that one model has the active marker.
  </Step>
  <Step title="Send a short test prompt">
    Select a model and send a short prompt:

    ```text
    Reply with hello.
    ```

    A model in the list or a stored credential does not prove that the network connection works or that your account has quota. A complete reply proves that the full path works.
  </Step>
</Steps>

## How `/login` and `/logout` work

The interactive authentication commands follow these rules:

- **`/login` with no argument:** Opens **Select authentication method:**, with **Use a subscription** and **Use an API key**.
- **`/login PROVIDER_ID`:** The result depends on the provider:
  - If the provider supports only one method, the command goes directly to sign-in.
  - If the provider supports both OAuth and an API key, the command opens the method chooser.
  - In other cases, the command enters the provider ID in the provider search filter.

  Some OAuth providers, such as OpenRouter, do not sell subscription plans. For these providers, the chooser shows **Use an account**, not **Use a subscription**, and provider lists show **account**.
- **Status indicators:** The provider status shows if credentials exist in `auth.json`, an environment variable, `--api-key`, or `models.json`. The status does not test the live connection.
- **Cancel:** To stop a sign-in, press `Esc` or `Ctrl+C`. Atomic shows the previous menu again, and your saved credentials do not change.
- **Sign out:** Run `/logout [PROVIDER_ID]` or `atomic auth logout PROVIDER_ID`. The command removes the credentials from `~/.atomic/agent/auth.json` and the legacy file `~/.pi/agent/auth.json`. A sign-out never clears environment variables, `--api-key` flags, or `models.json` entries.

## Troubleshoot authentication

If the sign-in fails or models do not appear, examine these frequent causes:

- **`/model` shows no models:** Make sure that you completed `/login`, or exported the environment variable of the provider in the same shell. Run `atomic auth check --provider PROVIDER_ID --json`. The output shows if Atomic finds the credential. If the credential is not ready, the `reason` field tells you why.
- **The browser callback fails over SSH or on a remote host:** Add `--no-browser` to `atomic auth login PROVIDER_ID`. You can also paste the final redirect URL from the browser into the `/login` prompt.
- **The provider still shows as signed in after `/logout`:** Check if the API-key environment variable of the provider is set in your shell. Do not show its value:
  - On macOS and Linux, run `test -n "$ANTHROPIC_API_KEY" && echo set`.
  - In Windows PowerShell, run `Test-Path Env:ANTHROPIC_API_KEY`.

  Also examine `~/.atomic/agent/models.json`. `/logout` removes only the saved entries in `auth.json`.

## Next steps

Continue to [Run your first session](/getting-started/first-session). To compare providers and configure model cycling, see [Choose a model](/models/choose-a-model).
