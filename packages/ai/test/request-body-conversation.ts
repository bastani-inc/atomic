import type { Api, AssistantMessage, Message, ToolResultMessage } from "../src/types.ts";

function random(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
	return { next, int: (limit: number) => Math.floor(next() * limit) };
}

const TEXTS = ["plain", 'a "quoted" \\ line\nnext', "é😀", "", "   ", "\ud800 lone"];

/**
 * A conversation that grows the way an agent's does: a user turn, then replies with tool calls and their results.
 * Each item is the conversation after one more turn.
 */
export function conversation(seed: number, turns: number, api: Api = "openai-completions"): Message[][] {
	const rng = random(seed);
	const text = () => TEXTS[rng.int(TEXTS.length)]! + rng.int(1000);
	const messages: Message[] = [];
	const snapshots: Message[][] = [];
	let call = 0;
	for (let turn = 0; turn < turns; turn++) {
		if (rng.next() < 0.5 || messages.length === 0) {
			messages.push({
				role: "user",
				content:
					rng.next() < 0.5
						? text()
						: [
								{ type: "text", text: text() },
								...(rng.next() < 0.3
									? [{ type: "image" as const, data: `AAAA${rng.int(99)}`, mimeType: "image/png" }]
									: []),
							],
				timestamp: turn,
			});
		}
		const toolCalls = Array.from({ length: rng.int(3) }, () => ({
			type: "toolCall" as const,
			id: rng.next() < 0.2 ? `call_${call++}|item_${rng.int(1e6)}` : `call_${call++}`,
			name: rng.next() < 0.5 ? "bash" : "read",
			arguments: { command: text() },
		}));
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				...(rng.next() < 0.3 ? [{ type: "thinking" as const, thinking: text() }] : []),
				...(rng.next() < 0.7 ? [{ type: "text" as const, text: text() }] : []),
				...toolCalls,
			],
			api,
			provider: rng.next() < 0.8 ? "test-provider" : "other-provider",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: toolCalls.length > 0 ? "toolUse" : rng.next() < 0.1 ? "aborted" : "stop",
			timestamp: turn,
		};
		messages.push(assistant);
		for (const toolCall of toolCalls) {
			if (rng.next() < 0.1) continue;
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				content: [
					{ type: "text", text: text() },
					...(rng.next() < 0.2
						? [{ type: "image" as const, data: `BBBB${rng.int(99)}`, mimeType: "image/png" }]
						: []),
				],
				isError: false,
				timestamp: turn,
			};
			messages.push(result);
		}
		snapshots.push([...messages]);
	}
	return snapshots;
}
