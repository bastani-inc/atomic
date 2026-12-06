import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { RequestBodyEncoding } from "@bastani/atomic-ai/utils/request-body/encoding";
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

function resolveCollect(): () => void {
	const existing = (globalThis as { gc?: () => void }).gc;
	if (typeof existing === "function") return existing;
	v8.setFlagsFromString("--expose-gc");
	try {
		return vm.runInNewContext("gc") as () => void;
	} finally {
		v8.setFlagsFromString("--no-expose-gc");
	}
}

const collect = resolveCollect();

/** Whether `released` is collected once collections and the finalizers they schedule have settled. */
async function collected(released: WeakRef<object>): Promise<boolean> {
	for (let round = 0; round < 10; round++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
		collect();
		await new Promise((resolve) => setTimeout(resolve, 10));
		if (released.deref() === undefined) return true;
	}
	return false;
}

/** Sessions on one OpenAI Chat Completions model whose requests the test records. */
async function openSessions() {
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
		const body = init?.body;
		sent.push(body instanceof Uint8Array ? new TextDecoder().decode(body) : String(body));
		return new Response(
			`data: {"id":"r","choices":[{"index":0,"delta":{"content":"reply ${sent.length}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
			{ headers: { "content-type": "text/event-stream" } },
		);
	});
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
	return { sent, open };
}

test("each session encodes its requests with its own encoding, reusing its earlier requests' messages", async () => {
	const { sent, open } = await openSessions();
	const encode = vi.spyOn(RequestBodyEncoding.prototype, "encode");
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
	expect(encode.mock.results.map((result) => new TextDecoder().decode(result.value as Uint8Array))).toEqual(sent);
	const contents = (body: string) =>
		(JSON.parse(body) as { messages: Array<{ role: string; content: string | Array<{ text?: string }> }> }).messages
			.filter((message) => message.role === "user" || message.role === "assistant")
			.map(({ content }) => (typeof content === "string" ? content : content.map((part) => part.text).join("")));
	expect(contents(sent[1]!)).toEqual(["one", "reply 1", "two"]);
	expect(contents(sent[2]!)).toEqual(["three"]);
});

test("a session's encoding, with the messages it keeps, is released with the session", async () => {
	const { open } = await openSessions();
	const encode = vi.spyOn(RequestBodyEncoding.prototype, "encode");
	let session: AgentSession | undefined = await open();
	await session.prompt("one");
	const encoding = new WeakRef(encode.mock.contexts[0] as object);
	encode.mockRestore();
	session.dispose();
	sessions.splice(sessions.indexOf(session), 1);
	session = undefined;
	expect(await collected(encoding)).toBe(true);
});
