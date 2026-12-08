---
title: "Run Atomic in containers"
sidebarTitle: "Run in containers"
description: "Isolate Atomic or its built-in tools using Gondolin micro-VMs, Docker containers, or NVIDIA OpenShell sandboxes."
---

Use this guide to isolate Atomic, or its built-in file and shell tools. You can run them in a Gondolin micro virtual machine (micro-VM), a Docker container, or an NVIDIA OpenShell sandbox. Containerization is your outer isolation boundary. It is not the only safeguard. Also read [Manage security and project trust](/security). It tells you how project trust controls project extensions, skills, and settings before work starts.

By default, Atomic runs with all of your local user permissions. Select one of two isolation models:

1. Run the full `atomic` process in a container or a managed sandbox.
2. Run `atomic` on your host, and send the built-in file and shell tools to a micro-VM.

## Choose an isolation pattern

The following table compares the three supported isolation setups:

| Pattern | What is isolated | Best for | Notes |
| --- | --- | --- | --- |
| Gondolin micro-VM | Selected file tools, `bash`, and `!` commands | Tools that run in a local VM, while the credentials stay on the host | `search` and custom host extensions stay on the host. See [`examples/extensions/gondolin/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/gondolin). |
| Docker | The full `atomic` process in a local container | Simple local process and file system isolation | Provider API keys go into the container. |
| NVIDIA OpenShell | The full `atomic` process in a sandbox that a policy controls | Local or remote managed sandboxes where the gateway adds the credentials | Needs an OpenShell gateway. |

Extensions run where the `atomic` process runs. When you run `atomic` on the host with a tool-routing extension, the other loaded extensions still run on your host. The exception is extensions that also send their work to the VM. To send built-in file tools and `!` commands to a remote machine over SSH instead of a local micro-VM, see `examples/extensions/ssh.ts` in [Extension examples](/extensions/examples#remote-execution-and-sandboxes).

## Gondolin micro-VM

[Gondolin](https://github.com/earendil-works/gondolin) runs a local Linux micro-VM. Use the [Gondolin example extension](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/gondolin) when you want `atomic` on your host, and selected file tools and shell commands in the VM. This does not isolate the full session.

### Before you begin

Make sure that your host has these items:

- npm, and Node.js 23.6.0 or later. `@earendil-works/gondolin` needs them.
- QEMU, installed through your system package manager. For example, on macOS, run `brew install qemu`.

### Install and launch Gondolin

<Steps>
  <Step title="Copy the extension outside your global extensions directory">
    To use the extension only when you ask for it with `-e`, copy `examples/extensions/gondolin` to a standalone path, such as `~/.local/share/atomic-gondolin`. Then install its dependencies:

    ```bash
    cp -R "$(npm root -g)/@bastani/atomic/examples/extensions/gondolin" \
      ~/.local/share/atomic-gondolin
    cd ~/.local/share/atomic-gondolin
    npm ci --ignore-scripts
    ```
  </Step>
  <Step title="Launch Atomic from your project directory">
    Start Atomic with `-e` from the project directory that you want to mount at `/workspace` in the VM:

    ```bash
    cd PROJECT_DIR
    atomic -e ~/.local/share/atomic-gondolin
    ```

    Replace the following:

    - `PROJECT_DIR`: the path to the host project directory to mount at `/workspace`.
  </Step>
  <Step title="Verify VM routing">
    Run `/gondolin` in the session. Make sure that the output shows the full VM ID, the host workspace, the `/workspace` guest path, and the guest shell. Also make sure that the footer shows `Gondolin: VM_ID_PREFIX (/workspace)`. `VM_ID_PREFIX` is the first eight characters of the VM ID.
  </Step>
</Steps>

<Warning>
Do not copy the extension into `~/.atomic/agent/extensions/gondolin`, unless you want **all** `atomic` sessions on your machine to start a Gondolin VM automatically. That directory contains `index.ts` and `package.json`. For this reason, Atomic loads it globally and automatically, also without `-e`.
</Warning>

### What the Gondolin extension routes and omits

The example Gondolin extension sends selected built-in tools to the VM. Other tools stay on the host:

- **Workspace mount:** Mounts your current host working directory at `/workspace` in the VM. Edits in `/workspace` change your host files.
- **Routed tools and status:** Overrides `read`, `write`, `edit`, `bash`, `find`, and `ls`, and interactive `!` commands. Registers the `/gondolin` command and a footer status item (`Gondolin: VM_ID_PREFIX (/workspace)`).
- **Environment isolation:** Does not send host shell environment variables to VM commands. As a result, host API keys stay out of the VM.
- **Guest shell and tool limits:**
  - In the guest, it tries `bash` first. If `bash` is not available, it uses `/bin/sh`.
  - The routed `find` skips only `.git` and `node_modules`. It does not apply `.gitignore`.
  - The routed `read` finds images by filename extension (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`).
  - The routed `write` writes UTF-8 text.
- **Tools that stay on the host:** `search` stays on the host. Atomic does not send it to the VM. To search in the guest, use `bash` or `!`.

To make only the routed built-in tools available, and to prevent host Model Context Protocol (MCP) connections in a session, run this command:

```bash
atomic --no-mcp --tools read,write,edit,bash,find,ls \
  -e ~/.local/share/atomic-gondolin
```

`ls` is a built-in tool that is off by default. It is on only when you list it.

- `--no-mcp` disables host MCP server connections. Without `--no-mcp`, a `--tools` allowlist without `mcp__*` still connects host MCP servers. Their tools stay registered, and you can call them if you enable `codemode` or `tool_search`.
- A limited [`--tools`](/reference/cli#tool-options) list disables `intercom`, `subagent`, and other extension tools. But other loaded host extensions can still run code on the host.
- When you must fully prevent access to the host file system, isolate the full process.

## Docker

For a clean local container boundary, run the full `atomic` process in Docker.

### Before you begin

Before you build the Docker image, make sure that you have these items:

- Docker is installed, and it runs on your machine.
- Your shell has an exported model provider API key, for example `ANTHROPIC_API_KEY`.

### Build and run a container

<Steps>
  <Step title="Create Dockerfile.atomic">
    Save this Dockerfile. It uses the native archive installer:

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

    The archive installer unpacks a self-contained bundle. It does not need a JavaScript runtime. If you change this Dockerfile to use a minimal base image, keep these tools:

    - The standard POSIX core utilities.
    - `curl` (or `wget`).
    - `tar` and `gzip`.
    - `sha256sum` (or `shasum` or `openssl`).
    - On Linux that is not Alpine, `ldd`.

    `debian:bookworm-slim` already includes them.

    For Alpine Linux (`musl`), `install.sh` finds `/etc/alpine-release`, and it downloads the musl release archive (`atomic-linux-x64-musl.tar.gz` or `atomic-linux-arm64-musl.tar.gz`). Those archives include `libgcc` and `libstdc++`. As a result, standard Alpine needs no extra C++ runtime libraries. For the installer and the built-in tools, install `bash`, `ca-certificates`, `curl`, `git`, and `ripgrep`. See [Alpine and musl Linux archives](/getting-started/installation#alpine-and-musl-linux-archives).
  </Step>
  <Step title="Build and start the container">
    Build the image. Then start an interactive session with your project mounted at `/workspace`:

    ```bash
    docker build -t atomic-sandbox -f Dockerfile.atomic .

    docker run --rm -it \
      -e ANTHROPIC_API_KEY \
      -v "$PWD:/workspace" \
      -v atomic-home:/root/.atomic \
      atomic-sandbox
    ```

    `-v "$PWD:/workspace"` mounts your current directory at `/workspace`. As a result, edits in `/workspace` change your host files directly.
  </Step>
  <Step title="Confirm the container setup">
    In the running container, make sure that Atomic starts with no errors and can list `/workspace`. To make sure that your sessions stay across restarts, exit. Then start a new container with `-v atomic-home:/root/.atomic` and `--continue`.
  </Step>
</Steps>

### Install with npm in a Node.js image (alternative)

You can also install Atomic as a global npm package in a Node.js image. The native archive installer is better. Use a base image with [Node.js 24.20.0 or later](/getting-started/installation#nodejs-version):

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

To keep the data after the container exits, mount a named volume on `/root/.atomic` (`-v atomic-home:/root/.atomic`). This keeps the container-local settings (`/root/.atomic/agent`), and the default local SQLite database for sessions and snapshots (`/root/.atomic/workflows/journal.sqlite`).

If you mount only `/root/.atomic/agent`, you lose the session history when the container exits. This also occurs when you set `ATOMIC_CODING_AGENT_DIR=/root/.atomic/agent`, because Atomic still writes `journal.sqlite` outside that path, at `/root/.atomic/workflows/journal.sqlite`. To keep sessions with a mount of only the agent directory, do one of these steps:

- Mount `/root/.atomic` instead.
- Use `--session-store /root/.atomic/agent/journal.sqlite`, or set `ATOMIC_STORAGE` or `ATOMIC_SESSIONS_STORAGE`. See [Selecting storage per process](/storage#selecting-storage-per-process).
- Set [`ATOMIC_CODING_AGENT_DIR`](/environment-variables) to a subdirectory that is not the default, such as `/root/.atomic/agent/state`.

<Warning>
Do not bind-mount your host `~/.atomic` or `~/.atomic/agent` into a running container. This makes host credentials, settings, and sessions available to the container. OS file locks on `settings.json`, `auth.json`, `trust.json`, and session claims also do not work across host and container mounts of the same directory. See [Locks in the agent directory](/storage#locks-in-the-agent-directory). Give each container its own agent directory, and share session storage through a remote database. See [Sharing storage across hosts](/storage#sharing-storage-across-hosts) and [SDK session storage](/sdk/storage).
</Warning>

### Container runtime, network, and continuous integration (CI) options

The following table shows flags and environment variables that you frequently use in containers:

| Need | Flag or environment variable | Notes |
| --- | --- | --- |
| Node.js heap size | `ATOMIC_HEAP_MB` | On npm or Node.js installs, Atomic sets the heap to half the cgroup memory limit when that is larger than the Node default. To keep the Node default, set `0`. See [Diagnostics and performance](/environment-variables#diagnostics-and-performance). A non-interactive run that changes the heap size runs as a second Node.js process. On Linux and macOS, when your service manager stops the process that it started, also with `SIGKILL`, the second process stops as it does on `SIGTERM`. On Windows, Node.js usually puts the second process in a job that Windows ends with the first process. If Windows refuses that job, the second process continues to run. |
| Background shell cgroups | `ATOMIC_TASK_CGROUP=0` | On Linux with user-owned cgroup v2, Atomic keeps background shell trees in cgroups. If container cgroup policies block this, set `0`. See [Lifetime, retention, and process cleanup](/background-tasks/reference#lifetime-retention-and-cleanup). |
| Limited egress or offline | `--offline` or `ATOMIC_OFFLINE=1` | Disables automatic update checks, telemetry, and binary downloads. |
| Proxies and private certificate authorities (CAs) | `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` | You can also set `httpProxy` in [Network proxy settings](/settings#network-proxy). See [Transport Layer Security (TLS) certificates](/environment-variables#tls-certificates) and [PostgreSQL through an HTTP proxy](/storage/postgres#through-an-http-proxy). |
| Read container-local URLs | `ATOMIC_ALLOW_PRIVATE_URL_READS=1` | Set it only if `read` must get to `localhost` or private-network services in the container. |
| Headless and CI runs | `-p`, `--mode json`, `--mode rpc` (remote procedure call (RPC)), `--no-session`, `--approve`, `--no-approve` | Run without `-it`. See [Non-interactive usage](/guides/non-interactive). For shared CI fleets, set `ATOMIC_STORAGE`. See [CI and swarms](/guides/team-setup#ci-and-swarms). To cache package stores, use `.atomic/blueprint.yaml` and `atomic blueprint cache-key`. See [Set the environment up with a blueprint](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint). |

## NVIDIA OpenShell

Use [NVIDIA OpenShell](https://docs.nvidia.com/openshell/about/overview) for a sandbox that a policy controls. It has file system, process, network, credential, and inference controls. OpenShell runs sandboxes through a local gateway on Docker, Podman, or a VM runtime, or through a remote Kubernetes gateway.

### Before you begin

Before you create an OpenShell sandbox, make sure that you have these items:

- The `openshell` CLI is installed on your machine.
- You have the URL of a running local or remote OpenShell gateway.

### Launch Atomic in OpenShell

<Steps>
  <Step title="Register and select an OpenShell gateway">
    Connect the OpenShell CLI to your local or remote gateway:

    ```bash
    openshell gateway add GATEWAY_URL --name GATEWAY_NAME
    openshell gateway select GATEWAY_NAME
    ```

    Replace the following:

    - `GATEWAY_URL`: the URL of your OpenShell gateway.
    - `GATEWAY_NAME`: a short label for the gateway.
  </Step>
  <Step title="Launch Atomic inside a sandbox">
    Start Atomic in a dedicated OpenShell sandbox:

    ```bash
    openshell sandbox create --name atomic-sandbox --from atomic -- atomic
    ```
  </Step>
  <Step title="Optional: Transfer files for remote gateways">
    With a remote gateway, host files are not bind-mounted. As a result, edits in the sandbox do not change your local checkout. Clone in the sandbox, or copy files explicitly:

    ```bash
    openshell sandbox upload atomic-sandbox ./repo /workspace
    openshell sandbox download atomic-sandbox /workspace/repo ./repo-out
    ```
  </Step>
</Steps>

The full `atomic` process runs in the sandbox. As a result, built-in tools, `!` commands, and extension tools run in the OpenShell boundary.

### Route inference through OpenShell

OpenShell providers can keep raw model API keys outside the sandbox. When inference routing is enabled, tools in the sandbox call `https://inference.local`. The OpenShell gateway then adds the provider credentials to the request that it sends to the provider.

To route an OpenAI-compatible gateway endpoint, add a provider entry to `~/.atomic/agent/models.json` in the sandbox:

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

- `MODEL_ID`: the model identifier that your OpenShell gateway makes available.

When your OpenShell gateway has an Anthropic-compatible endpoint, use `"api": "anthropic-messages"`. You can also override `baseUrl` on a built-in provider entry. For all `models.json` and extension options, see [Configure custom models](/models) and [Build custom providers](/custom-provider).

## Troubleshoot containers

The following table shows frequent container and VM setup problems, and how to correct them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| Docker sessions are not there after the container exits | Only `/root/.atomic/agent` was mounted. `/root/.atomic/workflows/journal.sqlite` was outside the volume. | Mount `/root/.atomic` to a named volume, or use `--session-store /root/.atomic/agent/journal.sqlite`. |
| Background shell commands fail with cgroup permission errors in Linux containers | Container cgroup v2 policies prevent nested cgroups. | Set `ATOMIC_TASK_CGROUP=0` in the container environment. |
| All local Atomic sessions start a Gondolin VM | The Gondolin extension is in `~/.atomic/agent/extensions/`. | Move it outside `~/.atomic/agent/extensions/`, for example to `~/.local/share/atomic-gondolin`. Load it with `-e` when you need it. |
| `search` examines host files in a Gondolin session | The example Gondolin extension does not override `search`. | Limit tools with `--tools read,write,edit,bash,find,ls`, and search in the VM with `bash` or `!`. |

## Next steps

<Columns cols={2}>
  <Card title="Manage security and project trust" href="/security">
    Configure project trust, limit the tool allowlists, and export credentials safely.
  </Card>
  <Card title="Set up teams and CI" href="/guides/team-setup">
    Share Intercom and session storage across CI runners and team machines.
  </Card>
  <Card title="Non-interactive usage" href="/guides/non-interactive">
    Run Atomic with no interface in containers and CI pipelines, with `-p`, JSON, and RPC modes.
  </Card>
  <Card title="Environment variables" href="/environment-variables">
    Configure proxies, offline mode, custom CA certificates, and heap limits.
  </Card>
</Columns>
