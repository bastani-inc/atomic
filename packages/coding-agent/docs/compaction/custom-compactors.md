---
title: "Use custom compaction models"
sidebarTitle: "Custom compaction models"
description: "Enable built-in Morph or configure your own remote HTTP compactor model with custom parameters and automatic fallback to memory compaction."
---

This guide shows how to enable Atomic's built-in Morph compactor or register your own remote HTTP compactor in `models.json`. Use a custom compaction model when you want a dedicated endpoint to compress active context into a `<compacted-context>` block instead of clearing context outright.

Your full conversation still stays verbatim in session history, and the boundary includes the same history recovery steps as [memory compaction](/compaction/memory-compaction) so the agent can look up anything the compactor left out.

<Warning>
A remote compactor receives your active in-context conversation and uses its own provider credentials. Enable a remote compactor only when your policy allows sending session content to that endpoint.
</Warning>

## Before you begin

To enable a remote compactor, make sure you have:

- Atomic installed and signed in to a chat model provider (see [Quickstart](/quickstart)).
- An API key for Morph (`MORPH_API_KEY`) or credentials and a base URL for your own HTTP compactor endpoint.

## Enable built-in Morph

<Steps>
  <Step title="Authenticate Morph">
    Run `/login morph` inside Atomic, or export `MORPH_API_KEY` in your shell:

    ```bash
    export MORPH_API_KEY="MORPH_KEY"
    ```

    Replace the following:

    - `MORPH_KEY`: your Morph API key.
  </Step>
  <Step title="Select the compaction model">
    Open `/settings`, select **Compaction model**, and pick `morph/morph-compactor`. The change applies immediately with no `/reload` or restart.
  </Step>
  <Step title="Verify compaction">
    In a session with at least two messages, run `/compact` and confirm that the boundary line displays `morph/morph-compactor` with before/after token counts.
  </Step>
</Steps>

## How custom compactors work

When `compactionModel` names a registered compactor, Atomic sends the current context window—prior compacted text first, followed by role-labeled user messages, assistant replies, tool calls, tool results, shell outputs, and extension messages—in one HTTP `POST` request:

- **No forced request defaults:** Atomic sends `{ messages, query, model }` plus any optional keys you place in `compactionParams`. When `compactionParams` is omitted, Atomic adds no provider-specific fields so the remote API uses its own defaults.
- **No built-in output cap:** Atomic keeps whatever the endpoint returns. To ask the endpoint for shorter output, set its own parameter in `compactionParams` (for Morph, `compression_ratio`). To reject long responses locally, set `maxTokens` on the compactor model: output exceeding that token estimate falls back to memory compaction. `maxTokens` has no default.
- **No compaction loops:** If a compactor returns output that still exceeds the automatic threshold, Atomic keeps it and doesn't re-compact before every tool call of the same turn. The next user turn compacts again before its first request. On a provider context overflow, Atomic compacts and retries once; if the retry still overflows, Atomic shows the provider's error.
- **Filtering and secret redaction:** Images become omission markers, thinking blocks are omitted, role headers are wrapped in `<keepContext>` tags, and excluded messages (such as `!!` shell outputs and display-only extension messages) are skipped. If the endpoint echoes one of the request's credentials, Atomic replaces it with `[redacted]` before saving or displaying the output. In error text and fallback reasons, Atomic removes each credential of 8 or more characters wherever it appears, removes one of 4 to 7 characters only where it stands alone (inside a longer word it stays), and when one is shorter than 4 characters shows only the HTTP status or `error text not shown: the request's credential is too short to hide in it` in place of the request's error text (see [Compactor request contract](/compaction/reference#compactor-request-contract)).

## Select a compaction model {#select-a-compaction-model}

Open `/settings` and choose **Compaction model** to switch between **Automatic** ([memory compaction](/compaction/memory-compaction)) and any registered compactor immediately, without `/reload` or restarting.

Both built-in `morph/morph-compactor` and custom compactors from `~/.atomic/agent/models.json` or an extension appear in this searchable picker (authenticated models first; unauthenticated ones show `requires /login <provider>`). The picker updates project settings when a project override already exists, and global settings otherwise.

You can also set `compactionModel` directly in `~/.atomic/agent/settings.json` or a trusted project's `.atomic/settings.json`:

```json
{
  "compactionModel": "morph/morph-compactor"
}
```

These rules govern `compactionModel`:

- `"auto"` (lowercase) or `""` selects [memory compaction](/compaction/memory-compaction).
- Registered compactor IDs match `provider/model` **case-sensitively** (leading and trailing whitespace is trimmed).
- Compactor models never appear in `/model` and never run as chat models. Changing `compactionModel` doesn't affect [branch summaries](/compaction/branch-summaries).

Compaction never calls chat models or classifiers. At startup, after extensions load, and when you trust a project, Atomic resets any saved chat or classifier `compactionModel` to `"auto"`. Compactor IDs and unknown IDs stay as written; an unknown ID falls back to memory compaction with a notice.

For per-run overrides, live SDK or RPC switching, and registering compactors from extensions, see [Compaction reference](/compaction/reference), [Compaction and tree navigation](/sdk#compaction-and-tree-navigation), and [Custom providers API reference](/custom-provider/api-reference).

## Configure Morph or add a custom compactor {#configure-morph-or-add-a-custom-compactor}

Configure endpoint-specific options on the compactor model in `~/.atomic/agent/models.json` rather than in `settings.json` (see [Remote compaction models](/models#remote-compaction-models)).

### Override built-in Morph parameters

Add a `modelOverrides` block under `providers.morph` in `~/.atomic/agent/models.json`:

```json
{
  "providers": {
    "morph": {
      "modelOverrides": {
        "morph-compactor": {
          "compactionParams": {
            "compression_ratio": 0.35,
            "preserve_recent": 2
          },
          "timeoutMs": 180000
        }
      }
    }
  }
}
```

### Register your own remote compactor

Add a custom provider entry with `"type": "compactor"` in `~/.atomic/agent/models.json`:

```json
{
  "providers": {
    "custom-compactor": {
      "baseUrl": "https://compact.example.com/v1",
      "apiKey": "$COMPACTOR_API_KEY",
      "headers": {
        "X-Team": "platform"
      },
      "models": [
        {
          "id": "compact-v2",
          "name": "Internal Compactor v2",
          "type": "compactor",
          "api": "custom-compact",
          "endpointPath": "/compress",
          "compactionParams": {
            "target_ratio": 0.4,
            "preserve_recent": 2
          },
          "timeoutMs": 180000
        }
      ]
    }
  }
}
```

Replace the following:

- `https://compact.example.com/v1`: your compactor endpoint's base URL.
- `COMPACTOR_API_KEY`: the environment variable holding your compactor API key.

The following fields control custom compactor requests:

- **`type: "compactor"`:** Registers the model as a compactor so it appears under **Compaction model** in `/settings` instead of `/model`.
- **`api`:** Required on the provider or model for custom compactors (built-in Morph uses `"api": "morph-compact"`). Entries under `modelOverrides` inherit their provider's `api` and `baseUrl`.
- **`compactionParams`:** Merges arbitrary endpoint keys into the JSON request body alongside `{ messages, query, model }`. Omit it to let the server apply its defaults.
- **`endpointPath`:** Appends to `baseUrl` (default `"/compact"`). Set `"endpointPath": ""` to `POST` directly to `baseUrl`.
- **`timeoutMs`:** Overrides the default 120-second request timeout.
- **`maxTokens`:** Optional estimated-token limit on the response (no default; longer output falls back to memory compaction).
- **`headers`:** Supports `$ENV`, `${ENV}`, and `!command` for custom auth headers (such as `"X-API-Key": "$COMPACTOR_API_KEY"`). Atomic removes the values of credential headers from errors and compacted output automatically.

For the exact HTTP payload, header rules, token estimator, and response shape, see [Compactor request contract](/compaction/reference#compactor-request-contract).

## Automatic fallback to memory compaction {#automatic-fallback-to-memory-compaction}

Every compactor failure falls back automatically to **Automatic** ([memory compaction](/compaction/memory-compaction)) so an unreachable, unauthenticated, or slow endpoint never stalls your session. Atomic doesn't retry the remote request. If the endpoint reports exhausted quota, the SDK marks that failure as non-retryable; wait for your quota to reset before trying remote compaction again:

```text
Compaction starts
  ├─ Cancelled by user or extension        -> Cancelled (context unchanged)
  ├─ Extension supplies replacement text   -> Context compacted (extension)
  ├─ Compaction model is "" or "auto"      -> Memory compaction (cleared)
  ├─ Unknown, chat, or classifier model    -> Automatic fallback (cleared)
  └─ Registered compactor model
       ├─ Success (within maxTokens)       -> Context compacted (compactor)
       └─ Missing auth, HTTP/network error,
          timeout, Esc, empty/malformed
          output, or exceeds maxTokens     -> Automatic fallback (cleared)
```

Atomic prints a one-line notice (`Compaction model not used (<reason>); context cleared instead`) without exposing your API key or sensitive headers. Pressing `Esc` while a compactor request is running also falls back to memory compaction with reason `request aborted`. Taking over with `/compact`, closing the session, or an extension cancelling compaction stops compaction completely.

## Troubleshoot network and DNS errors

When Atomic can't reach a compactor server, the fallback notice names the connection failure while switching to memory compaction so you can keep working.

<Accordion title="Hostname can't be resolved (ENOTFOUND)">
Atomic prints:

```text
Compaction model not used (morph/morph-compactor failed: fetch failed: getaddrinfo ENOTFOUND api.morphllm.com); context cleared instead
```

Check your internet connection, proxy or VPN configuration, and the compactor's `baseUrl`.
</Accordion>

<Accordion title="Blocked by a DNS filter (0.0.0.0 or ::)">
A DNS filter such as NextDNS, Pi-hole, or AdGuard can block a compactor by resolving its domain to `0.0.0.0` or `::`. When the host resolves only to those addresses, Atomic names the domain to allow:

```text
Compaction model not used (morph/morph-compactor failed: fetch failed: ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR: tlsv1 alert internal error (api.morphllm.com resolves to 0.0.0.0, the address DNS filters such as NextDNS, Pi-hole or AdGuard return for blocked domains; allow api.morphllm.com in the resolver)); context cleared instead
```

Add that domain to your DNS filter's allowlist. Until then, Atomic keeps working with memory compaction.
</Accordion>

## What's next

Explore these related guides for wire details and custom model setup:

- Review the wire format and error classes in [Compaction reference](/compaction/reference).
- Configure other custom endpoints in [Configure custom models](/models).
