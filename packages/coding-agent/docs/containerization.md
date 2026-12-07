---
title: "Run Atomic in containers"
sidebarTitle: "Run in containers"
description: "Isolate Atomic or its built-in tools using Gondolin micro-VMs, Docker containers, or NVIDIA OpenShell sandboxes."
---

Use this guide to isolate Atomic or its built-in file and shell tools inside a Gondolin micro virtual machine (micro-VM), a Docker container, or an NVIDIA OpenShell sandbox. Containerization is your outer isolation boundary, not the only safeguard; read [Manage security and project trust](/security) alongside this guide to see how project trust gates project extensions, skills, and settings before work starts.

By default, Atomic runs with all of your local user permissions. Choose between two isolation models:

1. Run the whole `atomic` process inside a container or managed sandbox.
2. Run `atomic` on your host and route built-in file and shell tools into a micro-VM.

## Choose an isolation pattern

The following table compares the three supported isolation setups:

| Pattern | What is isolated | Best for | Notes |
| --- | --- | --- | --- |
| Gondolin micro-VM | Selected file tools, `bash`, and `!` commands | Local VM tool routing while keeping credentials on the host | `search` and custom host extensions stay on the host. See [`examples/extensions/gondolin/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/gondolin). |
| Docker | Whole `atomic` process in a local container | Straightforward local process and filesystem isolation | Provider API keys enter the container. |
| NVIDIA OpenShell | Whole `atomic` process in a policy-controlled sandbox | Local or remote managed sandboxes with upstream credential injection | Requires an OpenShell gateway. |

Extensions run wherever the `atomic` process runs. When you run host `atomic` with a tool-routing extension, other loaded extensions still run on your host unless they also route their work into the VM. To route built-in file tools and `!` commands to a remote machine over SSH instead of a local micro-VM, see `examples/extensions/ssh.ts` in [Extension examples](/extensions/examples#remote-execution-and-sandboxes).

## Gondolin micro-VM

[Gondolin](https://github.com/earendil-works/gondolin) runs a local Linux micro-VM. Use the [Gondolin example extension](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/gondolin) when you want `atomic` on your host with selected file tools and shell commands routed into the VM. This doesn't isolate the entire session.

### Before you begin

Confirm the following prerequisites on your host:

- npm and Node.js 23.6.0 or later (required by `@earendil-works/gondolin`)
- QEMU installed through your system package manager (for example, `brew install qemu` on macOS)

### Install and launch Gondolin

<Steps>
  <Step title="Copy the extension outside your global extensions directory">
    Copy `examples/extensions/gondolin` to a standalone path such as `~/.local/share/atomic-gondolin` for opt-in use with `-e`, then install its dependencies:

    ```bash
    cp -R "$(npm root -g)/@bastani/atomic/examples/extensions/gondolin" \
      ~/.local/share/atomic-gondolin
    cd ~/.local/share/atomic-gondolin
    npm ci --ignore-scripts
    ```
  </Step>
  <Step title="Launch Atomic from your project directory">
    Start Atomic with `-e` from the project directory you want mounted at `/workspace` inside the VM:

    ```bash
    cd PROJECT_DIR
    atomic -e ~/.local/share/atomic-gondolin
    ```

    Replace the following:

    - `PROJECT_DIR`: The path to the host project directory to mount at `/workspace`.
  </Step>
  <Step title="Verify VM routing">
    Run `/gondolin` in the session. Confirm that the output shows the full VM ID, host workspace, `/workspace` guest path, and guest shell, and that the footer displays `Gondolin: VM_ID_PREFIX (/workspace)` (where `VM_ID_PREFIX` is the first eight characters of the VM ID).
  </Step>
</Steps>

<Warning>
Don't copy the extension into `~/.atomic/agent/extensions/gondolin` unless you want **every** `atomic` session on your machine to boot a Gondolin VM automatically. Because that directory contains both `index.ts` and `package.json`, Atomic auto-loads it globally even without `-e`.
</Warning>

### What the Gondolin extension routes and omits

The example Gondolin extension routes selected built-in tools into the VM while leaving others on the host:

- **Workspace mount:** Mounts your current host working directory at `/workspace` inside the VM. Edits under `/workspace` write through to your host files.
- **Routed tools and status:** Overrides `read`, `write`, `edit`, `bash`, `find`, and `ls`, plus interactive `!` commands. Registers the `/gondolin` command and a footer status item (`Gondolin: VM_ID_PREFIX (/workspace)`).
- **Environment isolation:** Doesn't forward host shell environment variables into VM commands, keeping host API keys out of the VM.
- **Guest shell and tool caveats:** Probes `bash` first inside the guest and falls back to `/bin/sh`. Routed `find` skips `.git` and `node_modules` only and doesn't apply `.gitignore`. Routed `read` detects images by filename extension (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`), and routed `write` writes UTF-8 text.
- **Unrouted tools:** `search` stays on the host and isn't routed into the VM. Run searches inside the guest through `bash` or `!`.

To expose only the routed built-in tools and prevent host Model Context Protocol (MCP) connections in a session, run:

```bash
atomic --no-mcp --tools read,write,edit,bash,find,ls \
  -e ~/.local/share/atomic-gondolin
```

`ls` is a built-in tool that is off by default unless listed. Adding `--no-mcp` disables host MCP server connections; without `--no-mcp`, a `--tools` allowlist omitting `mcp__*` still connects host MCP servers and keeps their tools registered (and callable if you enable `codemode` or `tool_search`). Restricting [`--tools`](/reference/cli#tool-options) disables `intercom`, `subagent`, and other extension tools, though other loaded host extensions can still run code on the host—use whole-process isolation when host filesystem access must be prevented completely.

## Docker

Run the whole `atomic` process inside Docker for a clean local container boundary.

### Before you begin

Confirm the following before building the Docker image:

- Docker is installed and running on your machine.
- You have a model provider API key exported in your shell (for example `ANTHROPIC_API_KEY`).

### Build and run a container

<Steps>
  <Step title="Create Dockerfile.atomic">
    Save the following Dockerfile using the native archive installer:

    ```dockerfile
    FROM debian:bookworm-slim

    RUN apt-get update \
      && apt-get install -y --no-install-recommends bash ca-certificates curl git ripgrep tar \
      && rm -rf /var/lib/apt/lists/*
    RUN curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh

    ENV PATH="/root/.local/bin:${PATH}"
    WORKDIR /workspace
    ENTRYPOINT ["atomic"]
    ```

    The archive installer unpacks a self-contained bundle with no JavaScript runtime required. If you adapt this Dockerfile to a minimal base image, keep standard POSIX core utilities plus `curl` (or `wget`), `tar`/`gzip`, `sha256sum` (or `shasum`/`openssl`), and `ldd` on non-Alpine Linux; `debian:bookworm-slim` already includes them.

    For Alpine Linux (`musl`), `install.sh` detects `/etc/alpine-release` and downloads the musl release archive (`atomic-linux-x64-musl.tar.gz` or `atomic-linux-arm64-musl.tar.gz`). Those archives bundle `libgcc` and `libstdc++`, so stock Alpine needs no extra C++ runtime libraries; install `bash`, `ca-certificates`, `curl`, `git`, and `ripgrep` for the installer and built-in tools (see [Alpine and musl Linux archives](/getting-started/installation#alpine-and-musl-linux-archives)).
  </Step>
  <Step title="Build and start the container">
    Build the image and launch an interactive session with your project mounted at `/workspace`:

    ```bash
    docker build -t atomic-sandbox -f Dockerfile.atomic .

    docker run --rm -it \
      -e ANTHROPIC_API_KEY \
      -v "$PWD:/workspace" \
      -v atomic-home:/root/.atomic \
      atomic-sandbox
    ```

    `-v "$PWD:/workspace"` mounts your current directory at `/workspace`, so edits under `/workspace` write directly to your host files.
  </Step>
  <Step title="Confirm the container setup">
    Inside the running container, check that Atomic starts cleanly and can list `/workspace`. Confirm your sessions persist across restarts by exiting and starting another container with `-v atomic-home:/root/.atomic` and `--continue`.
  </Step>
</Steps>

### Install with npm in a Node.js image (alternative)

You can also install Atomic as a global npm package in a Node.js image, though the native archive installer is preferred. Use a base image with [Node.js 24.20.0 or later](/getting-started/installation#nodejs-version):

```dockerfile
FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g --ignore-scripts @bastani/atomic

WORKDIR /workspace
ENTRYPOINT ["atomic"]
```

### Persist settings and sessions in Docker

Mount a named volume on `/root/.atomic` (`-v atomic-home:/root/.atomic`) to persist both container-local settings (`/root/.atomic/agent`) and the default local SQLite database for sessions and snapshots (`/root/.atomic/workflows/journal.sqlite`).

If you mount only `/root/.atomic/agent`, session history is lost when the container exits—even if you set `ATOMIC_CODING_AGENT_DIR=/root/.atomic/agent`, because Atomic still writes `journal.sqlite` outside that path at `/root/.atomic/workflows/journal.sqlite`. To persist sessions with an agent-only mount, either mount `/root/.atomic` instead, pass `--session-store /root/.atomic/agent/journal.sqlite` (or set `ATOMIC_STORAGE` or `ATOMIC_SESSIONS_STORAGE`; see [Selecting storage per process](/storage#selecting-storage-per-process)), or set [`ATOMIC_CODING_AGENT_DIR`](/environment-variables) to a non-default subdirectory such as `/root/.atomic/agent/state`.

<Warning>
Don't bind-mount your host `~/.atomic` or `~/.atomic/agent` into a running container. Beyond exposing host credentials, settings, and sessions, OS file locks on `settings.json`, `auth.json`, `trust.json`, and session claims don't coordinate safely across a host path and a container mount of the same directory (see [Locks in the agent directory](/storage#locks-in-the-agent-directory)). Give each container its own agent directory and share session storage through a remote database instead (see [Sharing storage across hosts](/storage#sharing-storage-across-hosts) and [SDK session storage](/sdk/storage)).
</Warning>

### Container runtime, network, and continuous integration (CI) options

The following table lists flags and environment variables commonly used inside containers:

| Need | Flag or environment variable | Notes |
| --- | --- | --- |
| Node.js heap sizing | `ATOMIC_HEAP_MB` | On npm/Node.js installs, Atomic sizes the heap to half the cgroup memory limit when larger than Node's default; set `0` to keep Node's default (see [Diagnostics and performance](/environment-variables#diagnostics-and-performance)). A non-interactive run that changes the heap size runs as a second Node.js process. On Linux and macOS, when your service manager stops the process it started, even with `SIGKILL`, the second process stops as it does on `SIGTERM`. On Windows, Node.js normally puts the second process in a job that Windows ends with the first process; if Windows refuses that job, the second process keeps running. |
| Background shell cgroups | `ATOMIC_TASK_CGROUP=0` | On Linux with user-owned cgroup v2, Atomic contains background shell trees in cgroups; set `0` if container cgroup policies block it (see [Lifetime, retention, and process cleanup](/background-tasks/reference#lifetime-retention-and-cleanup)). |
| Restricted egress or offline | `--offline` or `ATOMIC_OFFLINE=1` | Disables automatic update checks, telemetry, and binary downloads. |
| Proxies and private certificate authorities (CAs) | `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` | Or set `httpProxy` in [Network proxy settings](/settings#network-proxy). See [Transport Layer Security (TLS) certificates](/environment-variables#tls-certificates) and [PostgreSQL through an HTTP proxy](/storage/postgres#through-an-http-proxy). |
| Reading container-local URLs | `ATOMIC_ALLOW_PRIVATE_URL_READS=1` | Set only if `read` must reach `localhost` or private-network services inside the container. |
| Headless and CI runs | `-p`, `--mode json`, `--mode rpc` (remote procedure call (RPC)), `--no-session`, `--approve`, `--no-approve` | Run without `-it` (see [Non-interactive usage](/guides/non-interactive)). For shared CI fleets, set `ATOMIC_STORAGE` (see [CI and swarms](/guides/team-setup#ci-and-swarms)) and cache package stores with `.atomic/blueprint.yaml` and `atomic blueprint cache-key` (see [Set the environment up with a blueprint](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint)). |

## NVIDIA OpenShell

Use [NVIDIA OpenShell](https://docs.nvidia.com/openshell/about/overview) for a policy-controlled sandbox with filesystem, process, network, credential, and inference controls. OpenShell runs sandboxes through a local gateway backed by Docker, Podman, or a VM runtime, or through a remote Kubernetes gateway.

### Before you begin

Confirm the following before creating an OpenShell sandbox:

- The `openshell` CLI is installed on your machine.
- You have the URL of a running local or remote OpenShell gateway.

### Launch Atomic in OpenShell

<Steps>
  <Step title="Register and select an OpenShell gateway">
    Point the OpenShell CLI at your local or remote gateway:

    ```bash
    openshell gateway add GATEWAY_URL --name GATEWAY_NAME
    openshell gateway select GATEWAY_NAME
    ```

    Replace the following:

    - `GATEWAY_URL`: The URL of your OpenShell gateway.
    - `GATEWAY_NAME`: A short label for the gateway.
  </Step>
  <Step title="Launch Atomic inside a sandbox">
    Start Atomic inside a dedicated OpenShell sandbox:

    ```bash
    openshell sandbox create --name atomic-sandbox --from atomic -- atomic
    ```
  </Step>
  <Step title="Optional: Transfer files for remote gateways">
    With a remote gateway, host files aren't bind-mounted, so sandbox edits don't touch your local checkout. Clone inside the sandbox or copy files explicitly:

    ```bash
    openshell sandbox upload atomic-sandbox ./repo /workspace
    openshell sandbox download atomic-sandbox /workspace/repo ./repo-out
    ```
  </Step>
</Steps>

The whole `atomic` process runs inside the sandbox, so built-in tools, `!` commands, and extension tools run inside the OpenShell boundary.

### Route inference through OpenShell

OpenShell providers can keep raw model API keys outside the sandbox. When inference routing is enabled, tools inside the sandbox call `https://inference.local` and the OpenShell gateway injects provider credentials upstream.

To route an OpenAI-compatible gateway endpoint, add a provider entry to `~/.atomic/agent/models.json` inside the sandbox:

```json
{
  "providers": {
    "openshell": {
      "baseUrl": "https://inference.local/v1",
      "api": "openai-completions",
      "apiKey": "openshell-managed",
      "models": [
        { "id": "MODEL_ID" }
      ]
    }
  }
}
```

Replace the following:

- `MODEL_ID`: The model identifier exposed by your OpenShell gateway.

Use `"api": "anthropic-messages"` when your OpenShell gateway exposes an Anthropic-compatible endpoint, or override `baseUrl` on a built-in provider entry. See [Configure custom models](/models) and [Build custom providers](/custom-provider) for full `models.json` and extension options.

## Troubleshoot containers

The following table lists common container and VM setup issues and how to fix them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| Docker sessions disappear after container exit | Only `/root/.atomic/agent` was mounted, leaving `/root/.atomic/workflows/journal.sqlite` outside the volume. | Mount `/root/.atomic` to a named volume, or pass `--session-store /root/.atomic/agent/journal.sqlite`. |
| Background shell commands fail with cgroup permission errors in Linux containers | Container cgroup v2 policies restrict creating nested cgroups. | Set `ATOMIC_TASK_CGROUP=0` in the container environment. |
| Every local Atomic session boots a Gondolin VM | The Gondolin extension was copied into `~/.atomic/agent/extensions/`. | Move it outside `~/.atomic/agent/extensions/` (for example `~/.local/share/atomic-gondolin`) and load it on demand with `-e`. |
| `search` inspects host files in a Gondolin session | The example Gondolin extension doesn't override `search`. | Restrict tools with `--tools read,write,edit,bash,find,ls` and search inside the VM with `bash` or `!`. |

## Next steps

<Columns cols={2}>
  <Card title="Manage security and project trust" href="/security">
    Configure project trust, narrow tool allowlists, and export credentials safely.
  </Card>
  <Card title="Set up teams and CI" href="/guides/team-setup">
    Share Intercom and session storage across CI runners and team machines.
  </Card>
  <Card title="Non-interactive usage" href="/guides/non-interactive">
    Run Atomic headlessly in containers and CI pipelines with `-p`, JSON, and RPC modes.
  </Card>
  <Card title="Environment variables" href="/environment-variables">
    Configure proxies, offline mode, custom CA certificates, and heap limits.
  </Card>
</Columns>
