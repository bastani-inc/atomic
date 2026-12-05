<p align="center">
  <a href="https://github.com/bastani-inc/atomic">
    <img alt="Atomic logo" src="https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/docs/logo.svg" width="324">
  </a>
</p>

<p align="center">
  <b>@bastani/atomic-ai</b><br>
  One API for every LLM provider: models, auth, streaming, tools, images, classification, and thinking.
</p>

<p align="center">
  <a href="https://docs.bastani.ai/libraries/ai"><img alt="Docs" src="https://img.shields.io/badge/docs-atomic-blue?style=flat-square" /></a>
  <a href="https://www.npmjs.com/package/@bastani/atomic-ai"><img alt="npm" src="https://img.shields.io/npm/v/@bastani/atomic-ai?style=flat-square" /></a>
  <a href="https://github.com/bastani-inc/atomic"><img alt="GitHub" src="https://img.shields.io/badge/github-bastani--inc%2Fatomic-181717?style=flat-square&logo=github" /></a>
</p>

---

`@bastani/atomic-ai` is the unified large language model (LLM) client library that powers Atomic. Use it to build a `Models` collection across providers and stream, complete, generate images, or classify with token and cost tracking, automatic credential resolution, and portable conversation contexts you can move between models mid-session. For a stateful tool-calling loop, use [`@bastani/atomic-agent-core`](https://docs.bastani.ai/libraries/agent-core); for the full coding-agent CLI and SDK, use [`@bastani/atomic`](https://docs.bastani.ai/).

[Atomic](https://github.com/bastani-inc/atomic) runs on this package and publishes it with every release at the same version.

## Before you begin

Before you start, confirm you have the following:

- Node.js 24.20.0 or later
- An `OPENAI_API_KEY` environment variable (for the quick-start examples)

## Install

Install the package with npm:

```bash
npm install @bastani/atomic-ai
```

Inside an Atomic extension, you can import it without installing it because the running Atomic process provides it. See [Standalone libraries](https://docs.bastani.ai/libraries).

## Quick start

In production bundles, import a single provider (such as `@bastani/atomic-ai/providers/openai`) to avoid loading every built-in provider, or call `builtinModels()` to load the full catalog.

### Stream responses with tool calls

The following example streams text and tool-call deltas, executes the `get_time` tool, sends the tool result back to the model, and prints token usage and cost:

```typescript
import {
	type Context,
	createModels,
	type Tool,
	Type,
} from "@bastani/atomic-ai";
import { openaiProvider } from "@bastani/atomic-ai/providers/openai";

const models = createModels();
models.setProvider(openaiProvider());

const model = models.getModel("openai", "gpt-4o-mini");
if (!model) throw new Error("Model not found");

const tools: Tool[] = [
	{
		name: "get_time",
		description: "Get the current time.",
		parameters: Type.Object({
			timezone: Type.Optional(
				Type.String({
					description: "Optional IANA timezone, such as America/New_York",
				}),
			),
		}),
	},
];

const context: Context = {
	systemPrompt: "You are a helpful assistant.",
	messages: [
		{
			role: "user",
			content: "What time is it in UTC?",
			timestamp: Date.now(),
		},
	],
	tools,
};

const stream = models.stream(model, context);

for await (const event of stream) {
	switch (event.type) {
		case "text_delta":
			process.stdout.write(event.delta);
			break;
		case "thinking_delta":
			process.stdout.write(event.delta);
			break;
		case "toolcall_delta": {
			const partialCall = event.partial.content[event.contentIndex];
			if (partialCall?.type === "toolCall") {
				console.log(`[Streaming args for ${partialCall.name}]`);
			}
			break;
		}
		case "toolcall_end": {
			const args = JSON.stringify(event.toolCall.arguments);
			console.log(`\nTool called: ${event.toolCall.name}(${args})`);
			break;
		}
		case "error":
			console.error(`Error: ${event.error.errorMessage}`);
			break;
	}
}

const finalMessage = await stream.result();
context.messages.push(finalMessage);

const toolCalls = finalMessage.content.filter(
	(block) => block.type === "toolCall",
);
for (const call of toolCalls) {
	const timeZone =
		typeof call.arguments.timezone === "string"
			? call.arguments.timezone
			: "UTC";
	const result =
		call.name === "get_time"
			? new Date().toLocaleString("en-US", {
					timeZone,
					dateStyle: "full",
					timeStyle: "long",
				})
			: "Unknown tool";

	context.messages.push({
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text: result }],
		isError: false,
		timestamp: Date.now(),
	});
}

if (toolCalls.length > 0) {
	const continuation = await models.complete(model, context);
	context.messages.push(continuation);
	console.log("After tool execution:", continuation.content);
}

const { input, output } = finalMessage.usage;
console.log(`Tokens: ${input} in, ${output} out`);
console.log(`Cost: $${finalMessage.usage.cost.total.toFixed(4)}`);
```

### Run a non-streaming completion

The following example sends one prompt and prints the text blocks in the response:

```typescript
import { type Context, createModels } from "@bastani/atomic-ai";
import { openaiProvider } from "@bastani/atomic-ai/providers/openai";

const models = createModels();
models.setProvider(openaiProvider());
const model = models.getModel("openai", "gpt-4o-mini");
if (!model) throw new Error("Model not found");

const context: Context = {
	systemPrompt: "You are a concise assistant.",
	messages: [
		{
			role: "user",
			content: "Summarize HTTP 429 in one sentence.",
			timestamp: Date.now(),
		},
	],
};

const response = await models.complete(model, context);
for (const block of response.content) {
	if (block.type === "text") console.log(block.text);
}
```

Confirm that the script prints a one-sentence explanation of HTTP 429 to stdout.

## OAuth helper CLI

The package exposes an `atomic-ai` binary (with `pi-ai` kept as a legacy alias) for interactive OAuth sign-in. Run the following command to authenticate a supported provider and save credentials to `auth.json` in the current directory:

```bash
npx @bastani/atomic-ai login
```

Confirm that `auth.json` appears in the current directory with mode `0600` on POSIX platforms.

## Documentation

For the full guide, providers, image generation, classification, and API reference, see [@bastani/atomic-ai](https://docs.bastani.ai/libraries/ai).

## License

MIT. See [LICENSE](LICENSE).

Derived from pi by Mario Zechner and Earendil Works; see [NOTICE.md](NOTICE.md).
