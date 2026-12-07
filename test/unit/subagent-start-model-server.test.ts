import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { StartModelServer } from "../../scripts/perf/subagent-start/model-server.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function startServer(): Promise<{ server: StartModelServer; post: (body: string) => Promise<string> }> {
	const dir = mkdtempSync(join(tmpdir(), "subagent-start-model-"));
	const server = new StartModelServer({
		busy: 1,
		bigTurns: 1,
		bigCommand: "true",
		readPath: join(dir, "NOTES.md"),
		deltas: 0,
		deltaIntervalMs: 0,
		msgEvery: 10,
		eventsFile: join(dir, "events.jsonl"),
	});
	const port = await server.listen();
	cleanups.push(async () => {
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const post = async (body: string): Promise<string> =>
		(await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body })).text();
	return { server, post };
}

type Message = { readonly role: "user" | "assistant" | "tool"; readonly content: string };

/** A parent's `openai-completions` request body: the main session's system prompt names no benchmark role. */
function request(messages: readonly Message[]): string {
	return JSON.stringify({
		model: "ssp-model",
		messages: [{ role: "system", content: "You are the main session." }, ...messages],
		stream: true,
		tools: [],
	});
}

const card = (sender: number): Message => ({ role: "user", content: `Progress update from busy child ${sender}` });

test("a probe that steered updates follow in the same request still gets its subagent call, once", async () => {
	const { server, post } = await startServer();
	const before: Message[] = [
		{ role: "user", content: "SSP-LAUNCH" },
		{ role: "assistant", content: "ok" },
	];
	// Updates steered while the request was prepared join it after the probe, so the probe isn't the last user message.
	const probe: Message = { role: "user", content: "SSP-PROBE fork 5" };
	const first = await post(request([...before, probe, card(18), card(34)]));
	assert.match(first, /"tool_calls"/, "the probe got its call although updates followed it");
	assert.match(first, /\\"context\\":\\"fork\\"/);
	assert.ok(server.probeEmitted.has("fork-5"));
	// A later request with the same probe after the last assistant message doesn't make a second call.
	const again = await post(request([...before, probe, card(18), card(34), card(36)]));
	assert.doesNotMatch(again, /"tool_calls"/, "the probe was called twice");
});
