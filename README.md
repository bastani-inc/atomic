<h1 align="center">Atomic</h1>

<p align="center"><img width="800" height="450" alt="Atomic coding agent runtime" src="./assets/atomic-promo.gif" /></p>

<p align="center">
  <b>The verifiable coding agent runtime. Build your engineering process as explicit, checkable execution graphs.</b>
</p>

<p align="center">
  <b>Run verifiable engineering loops with control, alignment, and confidence.</b>
</p>

<p align="center">
  Atomic prioritizes verified results over quick replies. Complex runs can take hours or days because Atomic researches, implements, and verifies the work that quick coding-agent passes leave to you.
</p>

<p align="center">
  Engineers using Atomic report less babysitting, fewer code review comments, and less stress. You get work built and verified for production review, backed by evidence instead of another round of manual prompting.
</p>

<p align="center">
  <a href="#get-started"><b>Get started →</b></a>
  &nbsp;·&nbsp;
  <a href="#how-atomic-works">How it works</a>
  &nbsp;·&nbsp;
  <a href="#what-you-get">What you get</a>
  &nbsp;·&nbsp;
  <a href="#faq">FAQ</a>
  &nbsp;·&nbsp;
  <a href="https://docs.bastani.ai/">Docs</a>
</p>

<p align="center">
  <a href="https://docs.bastani.ai/"><img src="https://img.shields.io/badge/docs-atomic-blue" alt="Docs"></a>
  <a href="https://discord.gg/9CvdXUGXR4"><img src="https://img.shields.io/badge/join%20community-discord-5865F2?logo=discord&logoColor=white" alt="Discord"></a>
  <a href="https://bastani.ai/case-studies/gridd/"><img src="https://img.shields.io/badge/case%20study-GRiDD-7C3AED" alt="GRiDD case study"></a>
  <a href="https://deepwiki.com/bastani-inc/atomic"><img src="https://deepwiki.com/badge.svg" alt="Ask DeepWiki"></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/TypeScript-7.x-3178C6?logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
</p>

<p align="center">
  <sub>USED BY ENGINEERS AT</sub>
  <br /><br />
  <img src="./assets/used-by/meta.svg" height="20" alt="Meta" />
  &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <img src="./assets/used-by/microsoft.svg" height="20" alt="Microsoft" />
  &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <img src="./assets/used-by/salesforce.svg" height="20" alt="Salesforce" />
  &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <img src="./assets/used-by/gridd.svg" height="20" alt="GRiDD" />
</p>

<p align="center">
  If Atomic is useful to you, star the repository ⭐
</p>

**Users are reporting:**

- ⚡ A 1 to 1.5 hour reduction in manual verification per task compared to traditional coding agents, not including time saved from fewer follow-up fixes and reverts
- 🔀 ~95% merge rate on Atomic-generated PRs, with reduced follow-ups and a 0% revert rate
- 🛡️ Production incidents caught that CI didn't cover

<!-- feature-wall:featured:start -->

## Atomic Verifiable Runtime

Every row is a real Atomic session recorded from the installed product. Open the Atomic docs for reference or follow the crash course step by step.

<table>
<tr>
<td width="42%" valign="top">
<h4>Planner-worker intercom coordination</h4>
<p>Separate sessions message each other over intercom to split a job and agree on the answer.</p>
<p><a href="https://docs.bastani.ai/intercom"><sub>Atomic docs · Intercom</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#53-plannerworker-intercom-coordination"><sub>Crash course · 5.3 Planner-worker intercom coordination</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#53-plannerworker-intercom-coordination">
<picture>
<source srcset="assets/feature-wall/18-planner-worker-intercom.gif" type="image/gif">
<img src="assets/feature-wall/18-planner-worker-intercom.jpg" alt="Two Atomic sessions coordinating over intercom, one sending a question and the other replying" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Worktree-isolated parallel work</h4>
<p>Parallel agents each get their own git worktree, so concurrent edits cannot collide.</p>
<p><a href="https://docs.bastani.ai/subagents"><sub>Atomic docs · Subagents</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#52-worktree-isolated-parallel-work"><sub>Crash course · 5.2 Worktree-isolated parallel work</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#52-worktree-isolated-parallel-work">
<picture>
<source srcset="assets/feature-wall/17-worktree-parallel-work.gif" type="image/gif">
<img src="assets/feature-wall/17-worktree-parallel-work.jpg" alt="Atomic running parallel subagents in separate git worktrees and reporting a per-worktree diff" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Escalating to a human supervisor</h4>
<p>A delegate that hits a real product decision stops, asks the human supervising the run, and waits for the answer.</p>
<p><a href="https://docs.bastani.ai/intercom"><sub>Atomic docs · Intercom</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#54-escalating-to-a-human-supervisor"><sub>Crash course · 5.4 Escalating to a human supervisor</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#54-escalating-to-a-human-supervisor">
<picture>
<source srcset="assets/feature-wall/19-escalate-to-supervisor.gif" type="image/gif">
<img src="assets/feature-wall/19-escalate-to-supervisor.jpg" alt="One Atomic session escalating a null-email decision to its human supervisor over intercom, then applying the answer it receives" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Intercom context handoff</h4>
<p>Hand a task to another session with the context attached, instead of pasting it by hand.</p>
<p><a href="https://docs.bastani.ai/intercom"><sub>Atomic docs · Intercom</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#55-intercom-context-handoff"><sub>Crash course · 5.5 Intercom context handoff</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#55-intercom-context-handoff">
<picture>
<source srcset="assets/feature-wall/20-intercom-context-handoff.gif" type="image/gif">
<img src="assets/feature-wall/20-intercom-context-handoff.jpg" alt="One Atomic session handing a task to another over intercom with file and snippet attachments" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Delegating to bundled specialists</h4>
<p>Fan work out to scoped subagents that do the reading, so the main context stays small.</p>
<p><a href="https://docs.bastani.ai/subagents"><sub>Atomic docs · Subagents</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#51-delegating-to-bundled-specialists"><sub>Crash course · 5.1 Delegating to bundled specialists</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#51-delegating-to-bundled-specialists">
<picture>
<source srcset="assets/feature-wall/16-bundled-specialists.gif" type="image/gif">
<img src="assets/feature-wall/16-bundled-specialists.jpg" alt="Atomic delegating to bundled specialist subagents and collecting their findings" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Context compaction</h4>
<p>Compaction clears the context window, and the agent recovers what it needs from session history, <code>&lt;keepContext&gt;</code> spans first and verbatim.</p>
<p><a href="https://docs.bastani.ai/compaction"><sub>Atomic docs · Compaction</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#22-verbatim-compaction"><sub>Crash course · 2.2 Verbatim compaction</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#22-verbatim-compaction">
<picture>
<source srcset="assets/feature-wall/06-verbatim-compaction.gif" type="image/gif">
<img src="assets/feature-wall/06-verbatim-compaction.jpg" alt="Atomic answering after compaction by quoting a keepContext repo rule back exactly" width="100%">
</picture>
</a>
</td>
</tr>
</table>

<p><a href="#more-atomic-capabilities"><strong>Explore 19 more Atomic capabilities ↓</strong></a></p>

<!-- feature-wall:featured:end -->

Write repeatable procedures as skills. Use codemode to run checks, launch subagents, and bring their results back to the parent chat.

Atomic’s primitives are built for the software engineering lifecycle. Verification is built into the execution model.

Atomic is open so you can inspect and adapt it. You own the workflow, the evidence, and the rules for completion.

Own your intelligence. Build in the open. Question the defaults. Keep control of the process. ☠︎

<!-- readme-badges:start -->

### Works with your engineering stack

<p align="center">
  <a href="https://github.com/"><img src="assets/readme-badges/stack/github.svg" alt="Connect Atomic with GitHub"></a>
  <a href="https://gitlab.com/"><img src="assets/readme-badges/stack/gitlab.svg" alt="Connect Atomic with GitLab"></a>
  <a href="https://git-scm.com/"><img src="assets/readme-badges/stack/git.svg" alt="Use Git with Atomic"></a>
  <a href="https://www.atlassian.com/software/jira"><img src="assets/readme-badges/stack/jira.svg" alt="Connect Atomic with Jira"></a>
  <a href="https://linear.app/"><img src="assets/readme-badges/stack/linear.svg" alt="Connect Atomic with Linear"></a>
  <a href="https://www.notion.so/"><img src="assets/readme-badges/stack/notion.svg" alt="Connect Atomic with Notion"></a>
  <a href="https://slack.com/"><img src="assets/readme-badges/stack/slack.svg" alt="Connect Atomic with Slack"></a>
  <a href="https://www.docker.com/"><img src="assets/readme-badges/stack/docker.svg" alt="Use Docker with Atomic"></a>
  <a href="https://kubernetes.io/"><img src="assets/readme-badges/stack/kubernetes.svg" alt="Use Kubernetes with Atomic"></a>
  <a href="https://aws.amazon.com/"><img src="assets/readme-badges/stack/aws.svg" alt="Connect Atomic with AWS"></a>
  <a href="https://cloud.google.com/"><img src="assets/readme-badges/stack/google-cloud.svg" alt="Connect Atomic with Google Cloud"></a>
  <a href="https://azure.microsoft.com/"><img src="assets/readme-badges/stack/azure.svg" alt="Connect Atomic with Azure"></a>
  <a href="https://sentry.io/"><img src="assets/readme-badges/stack/sentry.svg" alt="Connect Atomic with Sentry"></a>
  <a href="https://www.datadoghq.com/"><img src="assets/readme-badges/stack/datadog.svg" alt="Connect Atomic with Datadog"></a>
  <a href="https://www.postgresql.org/"><img src="assets/readme-badges/stack/postgresql.svg" alt="Use PostgreSQL with Atomic"></a>
  <a href="https://playwright.dev/"><img src="assets/readme-badges/stack/playwright.svg" alt="Use Playwright with Atomic"></a>
  <a href="https://www.google.com/chrome/"><img src="assets/readme-badges/stack/chrome.svg" alt="Use Chrome with Atomic"></a>
  <a href="https://modelcontextprotocol.io/"><img src="assets/readme-badges/stack/mcp.svg" alt="Connect Atomic through MCP servers"></a>
  <a href="https://docs.bastani.ai/extensions"><img src="assets/readme-badges/stack/any-cli-or-api.svg" alt="Connect Atomic with any CLI or API"></a>
</p>

Atomic connects through installed CLIs, MCP servers, APIs, scripts, and custom extensions; you supply the credentials and permissions.

### Works with your models

<p align="center">
  <a href="https://platform.openai.com/docs/"><img src="assets/readme-badges/providers/openai.svg" alt="OpenAI provider badge for Atomic"></a>
  <a href="https://docs.anthropic.com/"><img src="assets/readme-badges/providers/anthropic.svg" alt="Anthropic provider badge for Atomic"></a>
  <a href="https://github.com/features/copilot"><img src="assets/readme-badges/providers/github-copilot.svg" alt="GitHub Copilot provider badge for Atomic"></a>
  <a href="https://openrouter.ai/"><img src="assets/readme-badges/providers/openrouter.svg" alt="OpenRouter provider badge for Atomic"></a>
  <a href="https://www.kimi.com/code"><img src="assets/readme-badges/providers/kimi.svg" alt="Kimi provider badge for Atomic"></a>
  <a href="https://x.ai/api"><img src="assets/readme-badges/providers/xai.svg" alt="xAI provider badge for Atomic"></a>
  <a href="https://www.ant-ling.com/en/"><img src="assets/readme-badges/providers/ant-ling.svg" alt="Ant Ling provider badge for Atomic"></a>
  <a href="https://azure.microsoft.com/en-us/products/ai-services/openai-service"><img src="assets/readme-badges/providers/azure-openai.svg" alt="Azure OpenAI provider badge for Atomic"></a>
  <a href="https://aws.amazon.com/bedrock/"><img src="assets/readme-badges/providers/amazon-bedrock.svg" alt="Amazon Bedrock provider badge for Atomic"></a>
  <a href="https://platform.deepseek.com/"><img src="assets/readme-badges/providers/deepseek.svg" alt="DeepSeek provider badge for Atomic"></a>
  <a href="https://build.nvidia.com/"><img src="assets/readme-badges/providers/nvidia-nim.svg" alt="NVIDIA NIM provider badge for Atomic"></a>
  <a href="https://ai.google.dev/gemini-api"><img src="assets/readme-badges/providers/google-gemini.svg" alt="Google Gemini provider badge for Atomic"></a>
  <a href="https://cloud.google.com/vertex-ai"><img src="assets/readme-badges/providers/google-vertex-ai.svg" alt="Google Vertex AI provider badge for Atomic"></a>
  <a href="https://mistral.ai/"><img src="assets/readme-badges/providers/mistral.svg" alt="Mistral provider badge for Atomic"></a>
  <a href="https://groq.com/"><img src="assets/readme-badges/providers/groq.svg" alt="Groq provider badge for Atomic"></a>
  <a href="https://inference-docs.cerebras.ai/"><img src="assets/readme-badges/providers/cerebras.svg" alt="Cerebras provider badge for Atomic"></a>
  <a href="https://developers.cloudflare.com/ai/"><img src="assets/readme-badges/providers/cloudflare-ai.svg" alt="Cloudflare AI provider badge for Atomic"></a>
  <a href="https://vercel.com/ai-gateway"><img src="assets/readme-badges/providers/vercel-ai-gateway.svg" alt="Vercel AI Gateway provider badge for Atomic"></a>
  <a href="https://z.ai/model-api"><img src="assets/readme-badges/providers/z-ai.svg" alt="Z.ai provider badge for Atomic"></a>
  <a href="https://opencode.ai/"><img src="assets/readme-badges/providers/opencode.svg" alt="OpenCode provider badge for Atomic"></a>
  <a href="https://huggingface.co/"><img src="assets/readme-badges/providers/hugging-face.svg" alt="Hugging Face provider badge for Atomic"></a>
  <a href="https://fireworks.ai/"><img src="assets/readme-badges/providers/fireworks-ai.svg" alt="Fireworks AI provider badge for Atomic"></a>
  <a href="https://www.together.ai/"><img src="assets/readme-badges/providers/together-ai.svg" alt="Together AI provider badge for Atomic"></a>
  <a href="https://www.minimax.io/"><img src="assets/readme-badges/providers/minimax.svg" alt="MiniMax provider badge for Atomic"></a>
  <a href="https://www.moonshot.ai/"><img src="assets/readme-badges/providers/moonshot-ai.svg" alt="Moonshot AI provider badge for Atomic"></a>
  <a href="https://qwen.ai/"><img src="assets/readme-badges/providers/qwen.svg" alt="Qwen provider badge for Atomic"></a>
  <a href="https://platform.xiaomimimo.com/"><img src="assets/readme-badges/providers/xiaomi-mimo.svg" alt="Xiaomi MiMo provider badge for Atomic"></a>
</p>

See [provider setup and the current catalog](https://docs.bastani.ai/providers). Availability depends on your credentials, subscription, region, and the provider catalog; one login does not unlock every provider.

#### Local and open models

<p align="center">
  <a href="https://github.com/ggml-org/llama.cpp"><img src="assets/readme-badges/local/llama-cpp.svg" alt="llama.cpp local model server badge for Atomic"></a>
  <a href="https://ollama.com/"><img src="assets/readme-badges/local/ollama.svg" alt="Ollama local model server badge for Atomic"></a>
  <a href="https://lmstudio.ai/"><img src="assets/readme-badges/local/lm-studio.svg" alt="LM Studio local model server badge for Atomic"></a>
  <a href="https://docs.vllm.ai/"><img src="assets/readme-badges/local/vllm.svg" alt="vLLM local model server badge for Atomic"></a>
  <a href="https://github.com/sgl-project/sglang"><img src="assets/readme-badges/local/sglang.svg" alt="SGLang local model server badge for Atomic"></a>
  <a href="https://huggingface.co/"><img src="assets/readme-badges/local/hugging-face.svg" alt="Hugging Face model hosting badge for Atomic"></a>
  <a href="https://www.llama.com/"><img src="assets/readme-badges/local/llama.svg" alt="Llama open model family badge for Atomic"></a>
  <a href="https://ai.google.dev/gemma"><img src="assets/readme-badges/local/gemma.svg" alt="Gemma open model family badge for Atomic"></a>
  <a href="https://github.com/deepseek-ai/"><img src="assets/readme-badges/local/deepseek.svg" alt="DeepSeek open model family badge for Atomic"></a>
  <a href="https://qwen.ai/"><img src="assets/readme-badges/local/qwen.svg" alt="Qwen open model family badge for Atomic"></a>
  <a href="https://github.com/MoonshotAI/"><img src="assets/readme-badges/local/kimi.svg" alt="Kimi open model family badge for Atomic"></a>
  <a href="https://github.com/zai-org/GLM-4.5"><img src="assets/readme-badges/local/glm.svg" alt="GLM open model family badge for Atomic"></a>
  <a href="https://mistral.ai/models/"><img src="assets/readme-badges/local/mistral.svg" alt="Mistral open model family badge for Atomic"></a>
  <a href="https://github.com/MiniMax-AI/"><img src="assets/readme-badges/local/minimax.svg" alt="MiniMax open model family badge for Atomic"></a>
  <a href="https://openai.com/open-models/"><img src="assets/readme-badges/local/gpt-oss.svg" alt="gpt-oss open model family badge for Atomic"></a>
</p>

Atomic can run tool-capable models exposed through llama.cpp, Ollama, LM Studio, vLLM, SGLang, Hugging Face, or a compatible OpenAI, Anthropic, or Google endpoint. Actual model and tool support depends on the server and model.

The model-family badges are representative open families, not a closed allowlist. See [Models](https://docs.bastani.ai/models) and [llama.cpp](https://docs.bastani.ai/llama-cpp).

<!-- readme-badges:end -->
---

## Get started

Do these steps to install Atomic, sign in to a model provider, and run your first session.

### Prerequisites

Before you install Atomic, make sure that you have these items:

- **Native installer tools:** `curl` and `tar` on macOS, Linux, or Windows Subsystem for Linux (WSL), or PowerShell on Windows.
- **Model-provider access:** A subscription sign-in that Atomic supports, or an API key.

### Install

Install the native binary for your platform, or use a global package manager.

#### Native install (recommended)

On macOS, Linux, or in a WSL terminal, run this command:

```bash
curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh
```

On Windows, run this command in PowerShell:

```powershell
irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1 | iex
```

To make sure that the installation is correct, open a new terminal and run this command:

```bash
atomic --version
```

The command shows the installed Atomic version. If your shell cannot find `atomic`, add the install directory to your `PATH`. The installer output tells you how.

If you installed Atomic with npm, pnpm, or Bun, [change to the native installer](https://docs.bastani.ai/getting-started/installation#switch-to-the-native-installer). For installer flags, updates, and how to uninstall, see [Install Atomic](https://docs.bastani.ai/getting-started/installation).

### Authenticate and run

1. Start Atomic in a project directory:

   ```bash
   atomic
   ```

2. Sign in to a provider. In the Atomic editor, run this command:

   ```text
   /login
   ```

   Select your provider, and do the steps that Atomic shows.

   Atomic supports browser and subscription sign-ins for OpenRouter, ChatGPT Plus/Pro (Codex), OpenAI ChatGPT sign-in, Claude Pro/Max, GitHub Copilot, Kimi Code, Meta (Muse subscription), and xAI. It also supports providers that use an API key. For provider details, see [Providers and models](./packages/coding-agent/README.md#providers-and-models). If Atomic does not support your provider, [open an issue](https://github.com/bastani-inc/atomic/issues/new) or contribute an integration.

   > **Note:** When you sign in to Claude from a third-party client, Anthropic bills the usage per token as extra usage. Your Claude plan limits do not apply.

   To authenticate with an API key, export the key before you start Atomic:

   ```bash
   export OPENROUTER_API_KEY=API_KEY
   atomic
   ```

   Replace the following:

   - `API_KEY`: your OpenRouter API key.

   Atomic stores provider credentials in `~/.atomic/agent/auth.json`. When the platform supports it, only your user can read or write this file. To make sure that your credentials work, run `atomic auth check --provider openrouter`.

3. Type a prompt in the editor, and press **Enter**. To try parallel work, ask Atomic to give a review to subagents and tell you what each subagent found.

To use Atomic without the interactive editor, run `atomic -p` with a prompt. Atomic shows the response and exits:

```bash
atomic -p "Summarize src/index.ts"
```

> **Warning:** Atomic has no built-in sandbox, and it does not ask for permission before each shell command. Tools and extensions run with your user permissions. Run autonomous work in a devcontainer, a VM, or a remote development machine. Do not run it on a host with sensitive data or credentials.

### Advanced installation options

You can also install Atomic as a global package with npm, pnpm, or Bun. The native installer is better. By default, package-manager installs use [Node.js 24.20.0 or newer](https://docs.bastani.ai/getting-started/installation#nodejs-version), also when you install with Bun. Run one of these commands:

```bash
npm install -g @bastani/atomic
# or: pnpm add -g @bastani/atomic
# or: bun add -g @bastani/atomic
```

Atomic does not need npm lifecycle scripts, so you can add `--ignore-scripts`. For details, see [Package managers](https://docs.bastani.ai/getting-started/installation#package-managers).

<details>
<summary><b>Devcontainer, terminal, and SDK references</b></summary>

Atomic runs in a standard devcontainer or VM. Give provider credentials to it through environment variables. For a Docker example that uses the native installer, see [Containerization](https://docs.bastani.ai/containerization).

For terminal settings, safety controls, and programmatic integration, see [Terminal setup](./packages/coding-agent/docs/terminal-setup.md), [Security](./packages/coding-agent/docs/security.md), and [Programmatic usage](./packages/coding-agent/README.md#programmatic-usage).

</details>

### Bring your skill stack

If you already have agent skills, add their directories to Atomic. You can also copy them into the project or user skill locations of Atomic. Atomic uses the Agent Skills standard, so you can use your Claude Code or Codex skill directories again with no changes. See [Use skills from other tools](./packages/coding-agent/docs/skills.md#use-skills-from-other-tools).

You can also [run a skill as a workflow](./packages/coding-agent/docs/skills.md#skills-as-workflows). To do this, describe its inputs, parallel steps, and necessary checks. If you have an earlier Atomic workflow definition, [ask Atomic to change it into a skill](./packages/coding-agent/docs/orchestration/migrating-workflows.md). The original file does not change.

<a id="migrating-from-another-coding-agent"></a>

### Migrate from another coding agent

Atomic publishes an **[`llms.txt`](https://docs.bastani.ai/llms.txt)** file that agents can read. Ask your coding agent to run this prompt:

```text
Install and set up Atomic by following https://docs.bastani.ai/llms.txt.
```

<!-- feature-wall:more:start -->

## More Atomic capabilities

Explore the rest of Atomic’s real recorded capabilities, with public docs and crash-course links for each one.

<table>
<tr>
<td width="42%" valign="top">
<h4>The agent interviews you</h4>
<p><code>ask_user_question</code> replaces the editor with a structured question UI mid-task, and your answers land in the transcript as data.</p>
<p><a href="https://docs.bastani.ai/tools"><sub>Atomic docs · Built-in tools</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#13-the-agent-interviews-you"><sub>Crash course · 1.3 The agent interviews you</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#13-the-agent-interviews-you">
<picture>
<source srcset="assets/feature-wall/03-agent-interviews-you.gif" type="image/gif">
<img src="assets/feature-wall/03-agent-interviews-you.jpg" alt="Atomic replacing the editor with a structured multiple-choice question UI that asks which config format to use" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Permission gate extension</h4>
<p>A <code>tool_call</code> hook catches a risky shell call before execution and asks the operator to allow or block it.</p>
<p><a href="https://docs.bastani.ai/extensions"><sub>Atomic docs · Extensions</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#a2-permission-gate-extension"><sub>Crash course · A.2 Permission gate extension</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#a2-permission-gate-extension">
<picture>
<source srcset="assets/feature-wall/32-permission-gate-extension.gif" type="image/gif">
<img src="assets/feature-wall/32-permission-gate-extension.jpg" alt="Atomic opening the permission-gate extension select dialog for sudo echo hi and blocking the bash tool call when No is chosen" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Block a dangerous command</h4>
<p>A tool-call hook inspects the arguments and rejects the call before it ever reaches your shell.</p>
<p><a href="https://docs.bastani.ai/extensions"><sub>Atomic docs · Extensions</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#32-block-a-dangerous-command"><sub>Crash course · 3.2 Block a dangerous command</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#32-block-a-dangerous-command">
<picture>
<source srcset="assets/feature-wall/09-block-a-dangerous-command.gif" type="image/gif">
<img src="assets/feature-wall/09-block-a-dangerous-command.jpg" alt="Atomic refusing a destructive shell command because a project-local hook rejected the tool call" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Full-screen TUI tool</h4>
<p>An extension can take over the whole screen with its own interactive component, then hand control back.</p>
<p><a href="https://docs.bastani.ai/tui"><sub>Atomic docs · TUI components</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#33-full-screen-tui-tool"><sub>Crash course · 3.3 Full-screen TUI tool</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#33-full-screen-tui-tool">
<picture>
<source srcset="assets/feature-wall/10-full-screen-tui-tool.gif" type="image/gif">
<img src="assets/feature-wall/10-full-screen-tui-tool.jpg" alt="A project-local extension taking over the Atomic screen with its own full-screen interactive component" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Embed the agent with the SDK</h4>
<p>Drive the same agent loop from your own TypeScript program, with your own tools and your own UI.</p>
<p><a href="https://docs.bastani.ai/sdk"><sub>Atomic docs · SDK</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#43-embed-the-agent-with-the-sdk"><sub>Crash course · 4.3 Embed the agent with the SDK</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#43-embed-the-agent-with-the-sdk">
<picture>
<source srcset="assets/feature-wall/15-embed-with-the-sdk.gif" type="image/gif">
<img src="assets/feature-wall/15-embed-with-the-sdk.jpg" alt="A TypeScript program using the Atomic SDK to run the agent loop and print its streamed output" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Build an extension</h4>
<p>Drop a TypeScript file into <code>.atomic/extensions/</code> and the agent gains a new tool in the running session.</p>
<p><a href="https://docs.bastani.ai/extensions"><sub>Atomic docs · Extensions</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#31-build-an-extension"><sub>Crash course · 3.1 Build an extension</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#31-build-an-extension">
<picture>
<source srcset="assets/feature-wall/08-build-an-extension.gif" type="image/gif">
<img src="assets/feature-wall/08-build-an-extension.jpg" alt="Atomic writing a project-local extension and then calling the new tool it registered" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Write a skill</h4>
<p>A <code>SKILL.md</code> file teaches the agent a procedure it loads on demand, in the same format Claude Code and Codex use.</p>
<p><a href="https://docs.bastani.ai/skills"><sub>Atomic docs · Skills</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#34-write-a-skill"><sub>Crash course · 3.4 Write a skill</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#34-write-a-skill">
<picture>
<source srcset="assets/feature-wall/11-write-a-skill.gif" type="image/gif">
<img src="assets/feature-wall/11-write-a-skill.jpg" alt="Atomic discovering a project-local SKILL.md and following the procedure it describes" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Local models via models.json</h4>
<p>Point Atomic at Ollama or any OpenAI-compatible endpoint by declaring it in <code>models.json</code>.</p>
<p><a href="https://docs.bastani.ai/models"><sub>Atomic docs · Custom models</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#42-local-models-via-modelsjson"><sub>Crash course · 4.2 Local models via models.json</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#42-local-models-via-modelsjson">
<picture>
<source srcset="assets/feature-wall/14-local-models.gif" type="image/gif">
<img src="assets/feature-wall/14-local-models.jpg" alt="A models.json entry declaring a local OpenAI-compatible endpoint, and Atomic listing the model it adds" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Headless print and JSON mode</h4>
<p><code>-p</code> prints one answer and exits; <code>--mode json</code> streams structured events, so Atomic drops into scripts and CI.</p>
<p><a href="https://docs.bastani.ai/json"><sub>Atomic docs · JSON event stream</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#41-headless-print-and-json-mode"><sub>Crash course · 4.1 Headless print and JSON mode</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#41-headless-print-and-json-mode">
<picture>
<source srcset="assets/feature-wall/13-headless-print-and-json.gif" type="image/gif">
<img src="assets/feature-wall/13-headless-print-and-json.jpg" alt="Atomic running headless with -p printing a single answer, then with --mode json streaming structured events" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Branching with tree, fork, clone</h4>
<p>Fork a session at any point and try a second approach without losing the first; <code>/tree</code> shows the whole shape.</p>
<p><a href="https://docs.bastani.ai/sessions"><sub>Atomic docs · Sessions</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#21-branching-with-tree-fork-clone"><sub>Crash course · 2.1 Branching with tree, fork, clone</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#21-branching-with-tree-fork-clone">
<picture>
<source srcset="assets/feature-wall/05-branching-tree-fork-clone.gif" type="image/gif">
<img src="assets/feature-wall/05-branching-tree-fork-clone.jpg" alt="Atomic showing the session tree after a fork, with the branch points listed" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>SQLite and JSONL sessions</h4>
<p>Sessions save to local SQLite by default and export or run as append-only JSONL files you can grep, diff, and script against.</p>
<p><a href="https://docs.bastani.ai/session-format"><sub>Atomic docs · Session format</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#23-sessions-are-just-jsonl"><sub>Crash course · 2.3 Sessions are just JSONL</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#23-sessions-are-just-jsonl">
<picture>
<source srcset="assets/feature-wall/07-sessions-are-jsonl.gif" type="image/gif">
<img src="assets/feature-wall/07-sessions-are-jsonl.jpg" alt="Atomic walking its own session JSONL one event per line, showing each event's type, id, and parent id" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Your first session</h4>
<p>One editor for prompts, <code>@</code> file references, and <code>!</code> shell commands, with steering you can type while the agent works.</p>
<p><a href="https://docs.bastani.ai/usage"><sub>Atomic docs · Using Atomic</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#11-your-first-session"><sub>Crash course · 1.1 Your first session</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#11-your-first-session">
<picture>
<source srcset="assets/feature-wall/01-first-session.gif" type="image/gif">
<img src="assets/feature-wall/01-first-session.jpg" alt="Atomic session answering a question about greeter.ts through an @ file reference, then running the file with an inline ! shell command" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>File-based todos</h4>
<p>Plans are durable files under <code>.atomic/todos/</code>: plain text you can grep, review, and commit alongside the code.</p>
<p><a href="https://docs.bastani.ai/tools"><sub>Atomic docs · Built-in tools</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#14-file-based-todos"><sub>Crash course · 1.4 File-based todos</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#14-file-based-todos">
<picture>
<source srcset="assets/feature-wall/04-file-based-todos.gif" type="image/gif">
<img src="assets/feature-wall/04-file-based-todos.jpg" alt="Atomic creating todos with the todo tool and then listing the resulting plain-text files under .atomic/todos" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>A handoff command of your own</h4>
<p>Package a repeatable handoff as a project-local slash command your whole team can run.</p>
<p><a href="https://docs.bastani.ai/prompt-templates"><sub>Atomic docs · Prompt templates</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#56-a-handoff-command-of-your-own"><sub>Crash course · 5.6 A handoff command of your own</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#56-a-handoff-command-of-your-own">
<picture>
<source srcset="assets/feature-wall/21-your-own-handoff-command.gif" type="image/gif">
<img src="assets/feature-wall/21-your-own-handoff-command.jpg" alt="A project-local slash command running a packaged intercom handoff from the Atomic editor" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Intercom group isolation</h4>
<p>Sessions in different groups cannot message each other; only an explicit read-only group peek crosses the boundary.</p>
<p><a href="https://docs.bastani.ai/intercom"><sub>Atomic docs · Intercom</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#a7-intercom-group-isolation"><sub>Crash course · A.7 Intercom group isolation</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#a7-intercom-group-isolation">
<picture>
<source srcset="assets/feature-wall/37-intercom-group-isolation.gif" type="image/gif">
<img src="assets/feature-wall/37-intercom-group-isolation.jpg" alt="Two Atomic sessions in separate Intercom groups, with the default session peeking at redteam before its cross-group send is rejected" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Prompt templates with arguments</h4>
<p>Project Markdown becomes a slash command with autocomplete hints and positional argument expansion.</p>
<p><a href="https://docs.bastani.ai/prompt-templates"><sub>Atomic docs · Prompt templates</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#a4-prompt-templates-with-arguments"><sub>Crash course · A.4 Prompt templates with arguments</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#a4-prompt-templates-with-arguments">
<picture>
<source srcset="assets/feature-wall/34-prompt-templates-arguments.gif" type="image/gif">
<img src="assets/feature-wall/34-prompt-templates-arguments.jpg" alt="Atomic finding the project component prompt template and expanding Button, onClick handler, and disabled support into the submitted prompt" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Runtime system-prompt mutation</h4>
<p>A live command toggles extension state, and <code>before_agent_start</code> rewrites the system prompt on the next turn.</p>
<p><a href="https://docs.bastani.ai/extensions"><sub>Atomic docs · Extensions</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#a3-runtime-system-prompt-mutation"><sub>Crash course · A.3 Runtime system-prompt mutation</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#a3-runtime-system-prompt-mutation">
<picture>
<source srcset="assets/feature-wall/33-runtime-system-prompt.gif" type="image/gif">
<img src="assets/feature-wall/33-runtime-system-prompt.jpg" alt="Atomic enabling the shipped pirate extension at runtime and answering the next TypeScript question with the mutated system prompt" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Keybindings and hot reload</h4>
<p>Every TUI action is remappable in global JSON; <code>/reload</code> applies the map without restarting the session.</p>
<p><a href="https://docs.bastani.ai/keybindings"><sub>Atomic docs · Keybindings</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#a1-keybindings-and-hot-reload"><sub>Crash course · A.1 Keybindings and hot reload</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#a1-keybindings-and-hot-reload">
<picture>
<source srcset="assets/feature-wall/31-keybindings-hot-reload.gif" type="image/gif">
<img src="assets/feature-wall/31-keybindings-hot-reload.jpg" alt="Atomic listing hotkey action ids, reloading a global keybinding map, and showing Ctrl+J insert a newline in the editor" width="100%">
</picture>
</a>
</td>
</tr>
<tr>
<td width="42%" valign="top">
<h4>Custom theme</h4>
<p>Theme the entire TUI from a project-local file and switch to it live with <code>/theme</code>.</p>
<p><a href="https://docs.bastani.ai/themes"><sub>Atomic docs · Themes</sub></a></p>
<p><a href="https://github.com/bastani-inc/atomic-crash-course#35-custom-theme"><sub>Crash course · 3.5 Custom theme</sub></a></p>
</td>
<td width="58%" valign="top">
<a href="https://github.com/bastani-inc/atomic-crash-course#35-custom-theme">
<picture>
<source srcset="assets/feature-wall/12-custom-theme.gif" type="image/gif">
<img src="assets/feature-wall/12-custom-theme.jpg" alt="Atomic displaying project-local theme JSON and offering my-theme in the live theme picker" width="100%">
</picture>
</a>
</td>
</tr>
</table>

<!-- feature-wall:more:end -->

---

## How Atomic works

In Atomic, a skill describes a repeatable procedure and the parent session uses codemode to call tools, launch specialist subagents, and check their results. After launching child subagents, the parent can keep working and continue from their completion notices.

Because Atomic is a fork of Pi, it works with the providers, tools, Model Context Protocol (MCP) servers, skills, and extensions already in your Pi stack.

Use direct chat for a small task. For a larger task, tell the parent the scope, how to verify the result, and when to stop. If a repair needs another round, run the check first. Child subagents have persisted, resumable sessions; an interrupted script doesn't automatically replay its actions.

Teams use Atomic for the following kinds of work:

- **Engineering runs:** Research, plan, implement, test, review, and release.
- **Debugging and migrations:** Reproduce, diagnose, patch, migrate in waves, and verify.
- **Research and triage:** Gather context, fan out analysis, classify issues, and synthesize findings.
- **QA, docs, and compliance:** Run repeatable checks with evidence and approval points.
- **Custom agent products:** Build on Atomic's runtime, SDK, tools, and skills.

### Examples

To research a focused part of a codebase, run the `research-codebase` skill:

```text
/skill:research-codebase how the rate limiter works in src/middleware/
```

To map a repository-wide change with durable artifacts, delegate to read-only subagents:

```text
Give one read-only agent to each subsystem. Map the old auth middleware call sites, then combine the findings with file and line references.
```

To run a bounded implementation and review loop, specify the spec, reviewer, and stop condition:

```text
Implement specs/2026-03-rate-limit.md. Have an independent agent review the patch, run the burst test, and stop when it returns 429 with Retry-After or after three repair attempts.
```

---

## What you get

Atomic combines codemode orchestration, bundled skills, specialized subagents, and shared-storage primitives in one runtime.

### 1. Codemode orchestration

The parent session can split a task across subagents, collect their results, and decide the next step from an actual check. Use `/tasks` to inspect running children and `/resume` to reopen the parent session. For fan-out, independent verification, tournaments, and bounded repair loops, see [Orchestration patterns](./packages/coding-agent/docs/orchestration/patterns.md).

### 2. Skills

Skills are reusable expert instructions and process modules. Atomic can select a skill automatically from its description, or you can invoke it directly with `/skill:<name>`. The following table lists the 22 bundled skills:

| Skill | Purpose |
| --- | --- |
| `agent-browser` | Automate browser interactions and end-to-end UI checks with `agent-browser`. |
| `agent-desktop` | Drive native macOS, Windows, and Linux desktop apps through their accessibility trees with `agent-desktop` (vercel-labs/agent-desktop, Apache-2.0). |
| `bro` | Restate the last message in plain human language without jargon. |
| `create-spec` | Produce a technical execution spec grounded in research and engineer feedback. |
| `feedback` | Draft, privacy-scrub, and submit Atomic bug reports or enhancement requests. |
| `herdr` | Control Herdr panes, tabs, workspaces, and agents when running inside Herdr (`HERDR_ENV=1`). |
| `how` | Explore a codebase to explain subsystem architecture, runtime flow, and code placement. |
| `impeccable` | Design, audit, and refine frontend interfaces. |
| `intercom` | Coordinate parent, child, and peer sessions on the same machine or across a shared database. |
| `liteparse` | Extract text, tables, and values from PDF, Office documents, and images locally. |
| `no-comments` | Audit and remove unnecessary comments, fix underlying workarounds, and encode real constraints. |
| `qlty` | Lint, auto-format, and measure code quality across 70+ linters through the `qlty` CLI. |
| `research-codebase` | Analyze a focused area and write a dated research document. |
| `show-me` | Explain topics visually with concise diagrams, code-shape sketches, and focused HTML artifacts (HumanLayer, MIT). |
| `skill-creator` | Create, improve, and evaluate reusable skills. |
| `subagent` | Delegate work through single agents, parallel groups, or forked context. |
| `tdd` | Apply a red-green-refactor loop and audit test suites. |
| `teach` | Combine `how` and `why` to explain a change or subsystem plainly at your pace. |
| `technical-documentation` | Write, review, or audit developer docs such as READMEs, guides, API references, CLI help, and release notes, following Google's developer documentation style guide (wondelai/skills, MIT). |
| `tmux` | Drive and verify terminal applications in `tmux` (or `psmux` on Windows). |
| `why` | Explain why code is the way it is from its commits and pull request discussions, with citations. |
| `workflow` | Organize multi-step work or [convert an earlier workflow into a reusable skill](./packages/coding-agent/docs/orchestration/migrating-workflows.md). |

### 3. Specialized subagents

Subagents are purpose-built agents with scoped context, tools, and termination conditions. Large, mixed, or growing contexts make attention harder; specialized agents reduce that risk through isolation, focus, tool scoping, and deliberate handoffs, and independent tasks can run in parallel.

The following table lists the nine bundled subagent definitions in [`packages/subagents/agents/`](./packages/subagents/agents/):

| Subagent                     | Purpose                                                    |
| ---------------------------- | ---------------------------------------------------------- |
| `worker`                     | Implement a bounded task and return a concise result.      |
| `codebase-locator`           | Locate files and components relevant to a task.            |
| `codebase-analyzer`          | Analyze implementation details.                            |
| `codebase-pattern-finder`    | Find similar implementations and usage examples.           |
| `codebase-online-researcher` | Fetch current documentation and authoritative web sources. |
| `codebase-research-locator`  | Find relevant prior research in the repository.            |
| `codebase-research-analyzer` | Extract decisions and rationale from local research.       |
| `code-simplifier`            | Refine recent code without changing behavior.              |
| `debugger`                   | Reproduce, diagnose, and verify fixes for failures.        |

### 4. Platform capabilities

Beyond the interactive terminal, Atomic provides the following runtime capabilities:

- **Shared session storage (PostgreSQL):** Persist sessions and multi-node Intercom across machines and CI runners; see [Session storage](https://docs.bastani.ai/storage) and [SDK session storage](https://docs.bastani.ai/sdk/storage).
- **Worktree snapshots, cross-machine resume, and blueprints:** Capture repository state alongside session history and rebuild dependencies automatically with `.atomic/blueprint.yaml`; see [Worktree snapshots](https://docs.bastani.ai/worktree-snapshots) and [Resume on any machine](https://docs.bastani.ai/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint).
- **MCP servers:** Connect external tools and data sources over MCP; see [MCP servers](https://docs.bastani.ai/mcp-servers).
- **Structured decisions:** Run typed classifier or chat decisions with `decide()` and `generateStructuredOutput()` without starting a full agent turn; see [Structured decisions](https://docs.bastani.ai/sdk/structured-decisions).
- **Compaction and custom compactors:** Clear context without a model call by default ([Memory compaction](https://docs.bastani.ai/compaction/memory-compaction)), or register custom remote endpoints ([Custom compactors](https://docs.bastani.ai/compaction/custom-compactors) and [Remote compaction models](https://docs.bastani.ai/models#remote-compaction-models)).
- **Programmatic integration:** Embed Atomic through the [TypeScript SDK](https://docs.bastani.ai/sdk), drive long-lived subprocesses over [RPC mode](https://docs.bastani.ai/rpc), or stream structured events in [JSON mode](https://docs.bastani.ai/json).

## Published packages

All public packages publish on npm under `@bastani/atomic*` and require Node.js 24.20.0 or later. The following table lists each package and its documentation:

| Package | Purpose | Docs |
| --- | --- | --- |
| `@bastani/atomic` | CLI, terminal user interface (TUI), bundled extensions, and TypeScript SDK | [Docs](https://docs.bastani.ai/) / [SDK](https://docs.bastani.ai/sdk) |
| `@bastani/atomic-ai` | Unified LLM client across providers, auth, streaming, tools, and classifiers | [Library docs](https://docs.bastani.ai/libraries/ai) |
| `@bastani/atomic-agent-core` | Stateful agent loop with tool execution, steering, and follow-up queues | [Library docs](https://docs.bastani.ai/libraries/agent-core) |
| `@bastani/atomic-tui` | Differential terminal UI framework with components, overlays, and key handling | [Library docs](https://docs.bastani.ai/libraries/tui) |
| `@bastani/atomic-codemode` | Sandboxed JavaScript execution for tool scripting | [Library docs](https://docs.bastani.ai/libraries/codemode) |
| `@bastani/atomic-schema` | Zero-`eval` JSON Schema builders and validators | [Library docs](https://docs.bastani.ai/libraries/schema) |
| `@bastani/atomic-telemetry` | Vendor-neutral telemetry contracts, metrics, and trace renderers | [Library docs](https://docs.bastani.ai/libraries/telemetry) |
| `@bastani/atomic-storage-postgres` | Optional PostgreSQL 16+ storage adapter for shared sessions and Intercom | [Library docs](https://docs.bastani.ai/libraries/storage-postgres) |

`@bastani/atomic-natives` is an internal N-API native module installed automatically with `@bastani/atomic`. For details, see [Standalone libraries](https://docs.bastani.ai/libraries).

---

## Documentation

Full documentation lives at **[docs.bastani.ai](https://docs.bastani.ai/)**. It covers the CLI and [TypeScript SDK](https://docs.bastani.ai/sdk), [session storage](https://docs.bastani.ai/storage), [worktree snapshots](https://docs.bastani.ai/worktree-snapshots), [blueprints](https://docs.bastani.ai/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint), [MCP servers](https://docs.bastani.ai/mcp-servers), [structured decisions](https://docs.bastani.ai/sdk/structured-decisions), security, containerized execution, codemode orchestration, configuration, [diagnostics](https://docs.bastani.ai/development), and provider setup.

The documentation source lives in [`packages/coding-agent/docs`](./packages/coding-agent/docs). Open a pull request to suggest a change.

## FAQ

This section answers common questions about Atomic's runtime model, scope, and artifacts.

### Is Atomic another coding agent?

Atomic includes a coding-agent CLI, and its core is the runtime around the agent session: scoped context, tools, executable checks, subagents, and human approvals.

### Why not use Claude Code, Codex, or OpenCode?

Use any interactive coding tool that fits the job. Use Atomic when work needs an explicit process you can inspect, version, resume, and verify. Atomic connects to model providers directly rather than wrapping those tools.

### How is Atomic different from products that fan out many agents?

Atomic can fan work out too. The difference isn't whether agents run in parallel; it's whether you control the context, handoffs, evidence, checks, and approval rules around that work. Parallel execution increases throughput, while assurance comes from the process you define and enforce.

### Is Atomic deterministic?

Model outputs vary across runs. Put deterministic checks in scripts and inspect their exit status and artifacts before relying on an answer.

### Why not Markdown checklists or `CLAUDE.md`?

A skill is Markdown the model can follow, and it can bundle scripts for checks that prose alone can't run. Reserve product and architectural decisions for human approval.

### Why not LangGraph or a generic agent framework?

Atomic is repo-native and focused on software engineering work: issues, research, specs, branches, diffs, tests, lint, artifacts, reviewers, approvals, and handoffs. It provides a coding-agent runtime rather than generic app building blocks.

### Where do artifacts live?

Choose project paths for deliverables you want to keep. Research commonly lives in `research/` and specs in `specs/`. A child subagent can return a file path for the parent to read and verify.

---

## Orchestration guide

See [Orchestration with codemode and subagents](./packages/coding-agent/docs/orchestration.md) to plan independent work, recover after interruption, and verify results.

## Support and ideas

Join the [Atomic Discord community](https://discord.gg/9CvdXUGXR4) for questions, help, feedback, feature ideas, and examples of what you have built.

<a id="contributing"></a>

## Contribute

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [DEV_SETUP.md](DEV_SETUP.md) for development setup and testing.

To share a reusable procedure, see [Author skills](./packages/coding-agent/docs/skills/authoring.md).

## License

MIT. See [LICENSE](LICENSE).

## Sponsors

Thanks to [Namespace](https://namespace.so/github-actions/?utm_source=oss&utm_campaign=atomic) for powering our CI/CD pipelines with fast macOS, Linux, and Windows runners.

[![CI powered by namespace badge](assets/namespace-badge.svg)](https://namespace.so/github-actions/?utm_source=oss&utm_campaign=atomic)

## Credits

Atomic builds on ideas and open-source work from the following projects:

- [Pi](https://pi.dev)
- [Superpowers](https://github.com/obra/superpowers)
- [Anthropic Skills](https://github.com/anthropics/skills)
- [Ralph Wiggum Method](https://ghuntley.com/ralph/)
- [OpenAI Codex Cookbook](https://github.com/openai/openai-cookbook)
- [HumanLayer](https://github.com/humanlayer/humanlayer)
- [Impeccable](https://github.com/pbakaus/impeccable)
