import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestBodyEncoding } from "@bastani/atomic-ai/utils/request-body-encoding";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeFileEnsuringDir } from "../../../test/helpers/runtime.js";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

let tempDir: string;
const sessions: AgentSession[] = [];

beforeEach(() => {
	tempDir = join(tmpdir(), `request-body-encoding-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });
});

afterEach(() => {
	for (const session of sessions.splice(0)) session.dispose();
	vi.restoreAllMocks();
	rmSync(tempDir, { recursive: true, force: true });
});

test("each session encodes its requests with its own encoding, reusing its earlier requests' messages", async () => {
	const baseUrl = "https://encoding.example/v1";
	const modelsPath = join(tempDir, "models.json");
	await writeFileEnsuringDir(
		modelsPath,
		JSON.stringify({
			providers: {
				example: { api: "openai-completions", baseUrl, apiKey: "test-key", models: [{ id: "test-model" }] },
			},
		}),
	);
	const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	const registry = await createModelRegistry(authStorage, modelsPath);
	const model = registry.find("example", "test-model");
	assert.ok(model, registry.getError());
	const sent: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
		sent.push(String(init?.body));
		return new Response(
			`data: {"id":"r","choices":[{"index":0,"delta":{"content":"reply ${sent.length}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
			{ headers: { "content-type": "text/event-stream" } },
		);
	});
	const encode = vi.spyOn(RequestBodyEncoding.prototype, "encode");
	const open = async () => {
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			model,
			authStorage,
			modelRuntime: getModelRuntime(registry),
			sessionManager: SessionManager.inMemory(tempDir),
			settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		});
		sessions.push(session);
		return session;
	};
	const first = await open();
	const second = await open();
	await first.prompt("one");
	await first.prompt("two");
	await second.prompt("three");

	expect(sent).toHaveLength(3);
	expect(encode).toHaveBeenCalledTimes(3);
	const [one, two, three] = encode.mock.contexts;
	expect(two).toBe(one);
	expect(three).not.toBe(one);
	// What each request sent is what the encoding produced, and it parses as the conversation so far.
	expect(encode.mock.results.map((result) => result.value)).toEqual(sent);
	const contents = (body: string) =>
		(JSON.parse(body) as { messages: Array<{ role: string; content: string | Array<{ text?: string }> }> }).messages
			.filter((message) => message.role === "user" || message.role === "assistant")
			.map(({ content }) => (typeof content === "string" ? content : content.map((part) => part.text).join("")));
	expect(contents(sent[1]!)).toEqual(["one", "reply 1", "two"]);
	expect(contents(sent[2]!)).toEqual(["three"]);
});
