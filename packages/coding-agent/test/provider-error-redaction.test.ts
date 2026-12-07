import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, Provider } from "@bastani/atomic-ai";
import { type AssistantMessage, createAssistantMessageEventStream } from "@bastani/atomic-ai/compat";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { removeTempDirectory, writeFileEnsuringDir } from "../../../test/helpers/runtime.js";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

const ECHOED_TOKEN = ["gho", "secretvalue1234567890abcdef"].join("_");
const FAKE_SK_KEY = ["sk", "fake-secret-token-9999999999"].join("-");
const groqFixtureKey = (tag: string): string => ["gsk", `${tag}1234567890ABCdef1234567890`].join("_");
const XAI_KEY = ["xai", "ABCdef1234567890ABCdef1234567890ABCdef1234567890"].join("-");
const GOOGLE_KEY = ["AIza", "SyD-abcdefghijklmnopqrstuvwxyz12345"].join("");
const NVAPI_KEY = `${["nvapi", "TrailingNewline1234567890abcdef"].join("-")}\n`;
/** The fallback provider's own key, which its failure echoes too. */
const BACKUP_KEY = "backup-KeyWithNoKnownShape-1234567890";
const BUILTINS = { subagents: false, mcp: false, "web-access": false, intercom: false } as const;

const NATIVE_MODEL: Model<Api> = {
	id: "native-model",
	name: "Native model",
	provider: "native",
	api: "openai-completions",
	baseUrl: "https://native.example",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 1_000,
};

function failingProvider(errorMessage: string): Provider {
	const stream: Provider["stream"] = (model) => {
		const out = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			stopReason: "error",
			errorMessage,
			timestamp: Date.now(),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		queueMicrotask(() => out.push({ type: "error", reason: "error", error: message }));
		return out;
	};
	return {
		id: NATIVE_MODEL.provider,
		name: "Native",
		auth: {
			apiKey: {
				name: "key",
				resolve: async ({ credential }) =>
					credential?.type === "api_key" ? { auth: { apiKey: credential.key }, source: "stored" } : undefined,
			},
		},
		models: [NATIVE_MODEL],
		stream,
		streamSimple: stream,
	};
}

/** Everything a failed turn shows its observers, as text: session events, agent state, messages and saved entries. */
interface Observed {
	events: string[];
	text(): string;
}

describe("provider error text never shows the request's credentials (#7062)", () => {
	let tempDir: string;
	let session: AgentSession | undefined;
	/** The test's model runtime: its catalog refreshes read the agent directory until they settle. */
	let runtime: ReturnType<typeof getModelRuntime> | undefined;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "atomic-provider-error-redaction-"));
	});

	afterEach(async () => {
		// The session writes to its agent directory, this temporary one, until dispose() resolves.
		await session?.dispose();
		session = undefined;
		await runtime?.whenRegistrationRefreshesSettled();
		runtime = undefined;
		vi.restoreAllMocks();
		removeTempDirectory(tempDir);
	});

	async function startSession(options: {
		apiKey: string;
		baseUrl?: string;
		fallback?: boolean;
		retries?: number;
		slowMessageStartHook?: boolean;
		/** A provider registered in code that fails every request with this text and no HTTP status. */
		nativeFailure?: string;
		/** Extra headers the example provider sends with every request. */
		headers?: Record<string, string>;
	}): Promise<{ session: AgentSession; observed: Observed }> {
		const modelsPath = join(tempDir, "models.json");
		await writeFileEnsuringDir(
			modelsPath,
			JSON.stringify({
				providers: {
					example: {
						api: "openai-completions",
						baseUrl: options.baseUrl ?? "https://provider.example/v1",
						apiKey: options.apiKey,
						...(options.headers ? { headers: options.headers } : {}),
						models: [{ id: "test-model" }],
					},
					backup: {
						api: "openai-completions",
						baseUrl: "https://backup.example/v1",
						apiKey: BACKUP_KEY,
						models: [{ id: "fallback-model" }],
					},
				},
			}),
		);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		if (options.nativeFailure !== undefined) {
			await authStorage.modify(NATIVE_MODEL.provider, async () => ({
				type: "api_key",
				key: "native-key-1234567890",
			}));
		}
		const registry = await createModelRegistry(authStorage, modelsPath);
		const modelRuntime = getModelRuntime(registry);
		runtime = modelRuntime;
		if (options.nativeFailure !== undefined)
			modelRuntime.registerNativeProvider(failingProvider(options.nativeFailure));
		const model = options.nativeFailure === undefined ? registry.find("example", "test-model") : NATIVE_MODEL;
		assert.ok(model, registry.getError());
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: tempDir,
			noSkills: true,
			extensionFactories: options.slowMessageStartHook
				? [
						(atomic) => {
							atomic.on("message_start", async () => {
								await new Promise((resolve) => setTimeout(resolve, 50));
							});
						},
					]
				: [],
		});
		await resourceLoader.reload();
		({ session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			model,
			authStorage,
			modelRuntime,
			resourceLoader,
			sessionManager: SessionManager.inMemory(tempDir),
			settingsManager: SettingsManager.inMemory({
				cacheWarming: "off",
				fallbackModels: options.fallback ? ["backup/fallback-model"] : undefined,
				retry: {
					enabled: options.retries !== undefined,
					maxRetries: options.retries ?? 0,
					baseDelayMs: 1,
					provider: { maxRetries: 0 },
				},
			}),
			builtins: BUILTINS,
		}));
		const started = session;
		const events: string[] = [];
		const states: string[] = [];
		started.subscribe((event) => {
			events.push(JSON.stringify(event));
			states.push(JSON.stringify(started.agent.state.errorMessage ?? null));
		});
		started.agent.subscribe(() => {
			states.push(JSON.stringify(started.agent.state.errorMessage ?? null));
		});
		return {
			session: started,
			observed: {
				events,
				text: () =>
					[
						...events,
						...states,
						JSON.stringify(started.agent.state.errorMessage ?? null),
						JSON.stringify(started.agent.state.messages),
						JSON.stringify(started.sessionManager.getEntries()),
					].join("\n"),
			},
		};
	}

	/** Answer every request with `status` and a body that echoes the key the request was sent with. */
	function respondWith(status: number, body: (key: string) => string): void {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const key = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /u, "") ?? "";
			return new Response(body(key), { status, headers: { "content-type": "application/json" } });
		});
	}

	const invalidKeyBody = (key: string) =>
		JSON.stringify({
			error: {
				message: `Incorrect API key provided: ${key} (Authorization: Bearer ${ECHOED_TOKEN})`,
				type: "invalid_request_error",
				code: "invalid_api_key",
			},
		});

	it.each([
		["a key with a known prefix", FAKE_SK_KEY],
		["a Groq-style key", groqFixtureKey("ABCdef")],
		["an xAI-style key", XAI_KEY],
		["a Google-style key", GOOGLE_KEY],
		["a key saved with a trailing newline", NVAPI_KEY],
		["a short key", "Zq7x2kP"],
	])("a 401 that echoes %s reaches no event, state, message, fallback or saved entry", async (_kind, key) => {
		respondWith(401, invalidKeyBody);
		const { session, observed } = await startSession({ apiKey: key, fallback: true, retries: 1 });

		await session.prompt("hello");

		const text = observed.text();
		assert.ok(!text.includes(key.trim()), "the request's key appears");
		assert.ok(!text.includes(BACKUP_KEY), "the fallback request's key appears");
		assert.ok(!text.includes(ECHOED_TOKEN), "the echoed bearer token appears");
		const failed = session.agent.state.messages.at(-1) as AssistantMessage;
		assert.equal(failed.stopReason, "error");
		assert.match(failed.errorMessage ?? "", /401/u);
		assert.match(failed.errorMessage ?? "", /\[redacted\]/u);
		assert.ok(observed.events.some((event) => event.includes('"type":"model_fallback_start"')));
		assert.ok(observed.events.some((event) => event.includes('"type":"model_fallback_end"')));
	});

	it("masks every credential a request sends, even more than sixteen of them", async () => {
		const headers = Object.fromEntries(
			Array.from({ length: 20 }, (_, index) => [`x-secret-${index}`, `Zk${index}mQ7xL2pR9vW4tY`]),
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const sent = new Headers(init?.headers);
			const echoed = Array.from({ length: 20 }, (_, index) => sent.get(`x-secret-${index}`)).join(" ");
			return new Response(JSON.stringify({ error: { message: `rejected ${echoed}` } }), {
				status: 401,
				headers: { "content-type": "application/json" },
			});
		});
		const { session, observed } = await startSession({ apiKey: FAKE_SK_KEY, headers });

		await session.prompt("hello");

		const text = observed.text();
		for (const value of Object.values(headers)) assert.ok(!text.includes(value), value);
		assert.match(session.agent.state.errorMessage ?? "", /^401/u);
	});

	it("an overloaded reply that echoes the key reaches neither the retry start nor its final error", async () => {
		const key = groqFixtureKey("RetryKey");
		respondWith(503, (echoed) =>
			JSON.stringify({ error: { message: `server overloaded for key ${echoed}`, type: "overloaded" } }),
		);
		const { session, observed } = await startSession({ apiKey: key, retries: 1 });

		await session.prompt("hello");

		assert.ok(!observed.text().includes(key));
		const retryStart = observed.events.find((event) => event.includes('"type":"auto_retry_start"'));
		const retryEnd = observed.events.find((event) => event.includes('"type":"auto_retry_end"'));
		assert.ok(retryStart?.includes("server overloaded for key [redacted]"), retryStart);
		assert.ok(retryEnd?.includes('"finalError":"503'), retryEnd);
	});

	it("a base URL's password never appears in the connection error", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${String(input)}`);
		});
		const { session, observed } = await startSession({
			apiKey: FAKE_SK_KEY,
			baseUrl: "http://alice:urlSecretPass999@127.0.0.1:9/v1",
		});

		await session.prompt("hello");

		assert.ok(!observed.text().includes("urlSecretPass999"));
		const failed = session.agent.state.messages.at(-1) as AssistantMessage;
		assert.match(failed.errorMessage ?? "", /Request cannot be constructed from a URL that includes credentials/u);
	});

	it("a branch summary's retry notice and failure never show the key", async () => {
		const key = groqFixtureKey("SummaryKey");
		let failing = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			if (!failing) {
				return new Response(
					'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			const sent = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /u, "") ?? "";
			return new Response(JSON.stringify({ error: { message: `server overloaded for key ${sent}` } }), {
				status: 503,
				headers: { "content-type": "application/json" },
			});
		});
		const { session, observed } = await startSession({ apiKey: key, retries: 1 });
		await session.prompt("first");
		await session.prompt("second");
		failing = true;

		const firstPrompt = session.sessionManager.getTree()[0];
		assert.ok(firstPrompt);
		const failure = await session.navigateTree(firstPrompt.entry.id, { summarize: true }).then(
			() => undefined,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		assert.ok(failure, "the summary should fail");
		assert.ok(!failure.includes(key), failure);
		assert.ok(!observed.text().includes(key));
		const scheduled = observed.events.find((event) => event.includes('"type":"summarization_retry_scheduled"'));
		assert.ok(scheduled?.includes("server overloaded for key [redacted]"), scheduled);
	});

	it("a key echoed with its slashes escaped, as some JSON encoders write it, is masked", async () => {
		const key = "Ab12/Cd34+Ef56=Gh78/Ij90Kl12Mn34Op56Qr78St";
		respondWith(401, (echoed) => `{"error":{"message":"bad key ${echoed.replaceAll("/", "\\/")}"}}`);
		const { session, observed } = await startSession({ apiKey: key });

		await session.prompt("hello");

		assert.ok(!observed.text().includes(key.replaceAll("/", "\\/")));
		assert.ok(!observed.text().includes("Ij90Kl12Mn34Op56Qr78St"));
	});

	it("a failure that only says its bearer token expired still moves to the fallback model", async () => {
		respondWith(200, () => "");
		vi.mocked(globalThis.fetch).mockImplementation(
			async () =>
				new Response(
					'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const { session, observed } = await startSession({
			apiKey: FAKE_SK_KEY,
			nativeFailure: "Bearer token expired",
			fallback: true,
			retries: 1,
		});

		await session.prompt("hello");

		const fallback = observed.events.find((event) => event.includes('"type":"model_fallback_start"'));
		assert.ok(fallback?.includes('"reason":"Bearer token expired"'), fallback);
		assert.ok(!observed.events.some((event) => event.includes('"type":"auto_retry_start"')));
		assert.equal(session.model?.id, "fallback-model");
	});

	it("a rate-limit reply shows the same guidance in the agent's state as in the events when a message_start hook is slow (#7067)", async () => {
		const key = groqFixtureKey("RateLimitKey");
		respondWith(429, (echoed) =>
			JSON.stringify({ error: { message: `Rate limit reached for key ${echoed}`, type: "rate_limit_exceeded" } }),
		);
		const { session, observed } = await startSession({ apiKey: key, slowMessageStartHook: true });

		await session.prompt("hello");

		const end = observed.events.find(
			(event) => event.includes('"type":"message_end"') && event.includes('"role":"assistant"'),
		);
		const shown = (JSON.parse(end ?? "{}") as { message?: AssistantMessage }).message?.errorMessage;
		assert.match(shown ?? "", /^Provider rate limit reached \(HTTP 429\)\./u);
		assert.equal(session.agent.state.errorMessage, shown);
		assert.ok(!observed.text().includes(key));
	});

	it("the agent's state holds the redacted text even when an extension's message_start hook is slow", async () => {
		const key = groqFixtureKey("SlowHookKey");
		respondWith(401, invalidKeyBody);
		const { session, observed } = await startSession({ apiKey: key, slowMessageStartHook: true });

		await session.prompt("hello");

		assert.ok(!observed.text().includes(key));
		assert.match(session.agent.state.errorMessage ?? "", /\[redacted\]/u);
	});
});
