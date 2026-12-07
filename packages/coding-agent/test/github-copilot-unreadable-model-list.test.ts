import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential } from "@bastani/atomic-ai";
import { clampThinkingLevel } from "@bastani/atomic-ai/compat";
import { GITHUB_COPILOT_MODELS } from "@bastani/atomic-ai/providers/github-copilot.models";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { accountModelListError, accountModelListProblems } from "../src/core/account-model-list.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelConfig } from "../src/core/model-config.js";
import { findInitialModel } from "../src/core/model-resolver.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { isUnknownModel } from "../src/core/unknown-model.js";

const PROVIDER = "github-copilot";
const NO_BUILTINS = { subagents: false, mcp: false, "web-access": false, intercom: false } as const;
/** A real built-in Copilot model, read from the catalog so the test names no model itself. */
const CATALOG_MODEL_ID = Object.keys(GITHUB_COPILOT_MODELS)[0] ?? "";
const KEY: Credential = { type: "api_key", key: "github_pat_example_token" };
const NO_SIGN_IN_ADVICE = /\/login|sign.?in|log.?in|api key/i;

function accountEntry(id: string): Record<string, unknown> {
	return {
		id,
		name: id,
		object: "model",
		model_picker_enabled: true,
		policy: { state: "enabled" },
		supported_endpoints: ["/chat/completions"],
		capabilities: {
			family: id,
			type: "chat",
			limits: { max_context_window_tokens: 128_000, max_output_tokens: 8_192 },
			supports: { streaming: true, tool_calls: true },
		},
	};
}

/** The account offers one model of the built-in catalog and one the catalog doesn't know. */
const ACCOUNT_IDS = [CATALOG_MODEL_ID, "example-account-model"];

/** What Node reports when the account running Atomic may not read the attributes of a folder above its state. */
function folderRefusal(): NodeJS.ErrnoException {
	return Object.assign(new Error("EPERM: operation not permitted, lstat 'C:\\Users\\pool\\.local'"), {
		errno: -4048,
		code: "EPERM",
		syscall: "lstat",
		path: "C:\\Users\\pool\\.local",
	});
}

const unavailable = () => new Response("unavailable", { status: 503 });
/** Copilot's answer for a model the account doesn't offer. */
const modelNotSupported = () =>
	Response.json(
		{ error: { message: "The requested model is not supported.", code: "model_not_supported" } },
		{ status: 400 },
	);

let agentDir: string;
let chatRequests: string[];

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "atomic-unreadable-model-list-"));
	chatRequests = [];
	stubNetwork();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

/** models.dev answers 404, the account's list names ACCOUNT_IDS, and model calls fail, unless told otherwise. */
function stubNetwork(
	options: { catalog?: () => Promise<Response>; list?: () => Response; chat?: () => Response } = {},
): void {
	vi.restoreAllMocks();
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = input instanceof Request ? input : new Request(input, init);
		if (request.url === "https://models.dev/api.json")
			return options.catalog ? options.catalog() : new Response("not found", { status: 404 });
		if (request.url.endsWith("/models"))
			return options.list ? options.list() : Response.json({ object: "list", data: ACCOUNT_IDS.map(accountEntry) });
		chatRequests.push(request.url);
		return options.chat ? options.chat() : new Response("no model calls in this test", { status: 500 });
	});
}

/** A runtime on `credential` after a network refresh, whose save of the account's list fails when `saving` is given. */
async function refreshed(credential: Credential, saving?: () => Error): Promise<ModelRuntime> {
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: credential }));
	const credentials = AuthStorage.create(join(agentDir, "auth.json"));
	if (saving) vi.spyOn(credentials, "modify").mockImplementation(async () => Promise.reject(saving()));
	const modelRuntime = await ModelRuntime.create({
		credentials,
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
	});
	await modelRuntime.refresh({ providers: [PROVIDER], allowNetwork: true });
	return modelRuntime;
}

async function session(
	modelRuntime: ModelRuntime,
	model = undefined as ReturnType<ModelRuntime["getModel"]>,
	settings: Parameters<typeof SettingsManager.inMemory>[0] = {},
) {
	const cwd = join(agentDir, "project");
	mkdirSync(cwd, { recursive: true });
	return createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		...(model ? { model } : {}),
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager: SettingsManager.inMemory(settings),
		builtins: NO_BUILTINS,
	});
}

function providerModelIds(modelRuntime: ModelRuntime): string[] {
	return modelRuntime
		.getAvailableSnapshot()
		.filter((model) => model.provider === PROVIDER)
		.map((model) => model.id);
}

function assertMentions(message: string | undefined, texts: readonly string[]): void {
	for (const text of texts)
		assert.ok(message?.includes(text), `${JSON.stringify(message)} does not mention ${JSON.stringify(text)}`);
	assert.doesNotMatch(message ?? "", NO_SIGN_IN_ADVICE);
}

/** The error names the provider, the folder, the OS error and what to change, and never calls it a sign-in problem. */
const SAVE_CAUSE_AND_FIX = [PROVIDER, "C:\\Users\\pool\\.local", "EPERM", "ATOMIC_CODING_AGENT_DIR"];
const FETCH_CAUSE_AND_FIX = [
	"couldn't read your GitHub Copilot model list (HTTP 503)",
	"retries on your next message",
	"/model",
];

const unreadableList = (error: unknown): boolean => {
	assert.equal((error as { code?: unknown }).code, "account_model_list_unreadable");
	assertMentions((error as Error).message, SAVE_CAUSE_AND_FIX);
	return true;
};

const unfetchedList = (error: unknown): boolean => {
	assert.equal((error as { code?: unknown }).code, "account_model_list_unfetched");
	assert.equal(
		(error as Error).message,
		"Atomic couldn't read your GitHub Copilot model list (HTTP 503); it retries on your next message. To continue now, choose a model with /model.",
	);
	return true;
};

describe("a GitHub Copilot account model list Atomic can't save on this machine", () => {
	it("offers no built-in model in its place and names the cause and the fix instead of a default", async () => {
		const modelRuntime = await refreshed(KEY, folderRefusal);

		assert.deepEqual(providerModelIds(modelRuntime), []);
		const initial = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime });
		assert.equal(initial.model, undefined);
		assertMentions(initial.fallbackMessage, SAVE_CAUSE_AND_FIX);
	});

	it("stops a turn of a session that has no model with that error", async () => {
		const { session: created, modelFallbackMessage } = await session(await refreshed(KEY, folderRefusal));
		try {
			assert.ok(isUnknownModel(created.model), `started on ${created.model?.provider}/${created.model?.id}`);
			assertMentions(modelFallbackMessage, SAVE_CAUSE_AND_FIX);
			await assert.rejects(created.prompt("hello"), unreadableList);
		} finally {
			await created.dispose();
		}
	});

	it("stops a turn on a built-in model chosen before, and a direct request for it, before any model call", async () => {
		const modelRuntime = await refreshed(KEY, folderRefusal);
		const { session: created } = await session(modelRuntime, modelRuntime.getModel(PROVIDER, CATALOG_MODEL_ID));
		try {
			await assert.rejects(created.prompt("hello"), unreadableList);
			const direct = await modelRuntime.completeSimple(modelRuntime.getModel(PROVIDER, CATALOG_MODEL_ID)!, {
				messages: [{ role: "user", content: "hello", timestamp: 0 }],
			});
			assert.equal(direct.stopReason, "error");
			assertMentions(direct.errorMessage, SAVE_CAUSE_AND_FIX);
			assert.deepEqual(chatRequests, []);
		} finally {
			await created.dispose();
		}
	});

	it("stops a request whose save failure became known while the request was being prepared", async () => {
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: KEY }));
		const credentials = AuthStorage.create(join(agentDir, "auth.json"));
		const modelRuntime = await ModelRuntime.create({
			credentials,
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
		});
		const model = modelRuntime.getModel(PROVIDER, CATALOG_MODEL_ID)!;

		const result = await modelRuntime.completeSimple(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{
				// While this request prepares its headers, a refresh reads the account's list and can't save it.
				transformHeaders: async (headers) => {
					vi.spyOn(credentials, "modify").mockImplementation(async () => Promise.reject(folderRefusal()));
					await modelRuntime.refresh({ providers: [PROVIDER], allowNetwork: true });
					return headers;
				},
			},
		);

		assert.equal(result.stopReason, "error");
		assertMentions(result.errorMessage, SAVE_CAUSE_AND_FIX);
		assert.deepEqual(chatRequests, []);
	});

	it("still runs a model the user defines in models.json for the provider", async () => {
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({ providers: { [PROVIDER]: { models: [{ id: "team-defined-model" }] } } }),
		);
		const modelRuntime = await refreshed(KEY, folderRefusal);

		assert.deepEqual(providerModelIds(modelRuntime), ["team-defined-model"]);
		assert.equal(modelRuntime[accountModelListError](PROVIDER, "team-defined-model"), undefined);
		assert.ok(modelRuntime[accountModelListError](PROVIDER, CATALOG_MODEL_ID));
	});

	it("offers the account's models again once a later refresh saves the list", async () => {
		// A token from the environment saves no list, so only the later refresh's outcome can clear the error.
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "github_pat_from_the_environment");
		const credentials = AuthStorage.create(join(agentDir, "auth.json"));
		const saving = vi.spyOn(credentials, "modify").mockImplementation(async () => Promise.reject(folderRefusal()));
		const modelRuntime = await ModelRuntime.create({
			credentials,
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
		});
		await modelRuntime.refresh({ providers: [PROVIDER], allowNetwork: true });
		assert.equal(modelRuntime[accountModelListProblems]().length, 1);

		saving.mockRestore();
		await modelRuntime.refresh({ providers: [PROVIDER], allowNetwork: true });

		assert.deepEqual(modelRuntime[accountModelListProblems](), []);
		assert.ok(providerModelIds(modelRuntime).length > 0);
	});

	it("keeps using a list saved before when saving a newer one fails", async () => {
		const modelRuntime = await refreshed({ ...KEY, availableModelIds: [CATALOG_MODEL_ID] }, folderRefusal);

		assert.deepEqual(providerModelIds(modelRuntime), [CATALOG_MODEL_ID]);
		const initial = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime });
		assert.equal(initial.model?.id, CATALOG_MODEL_ID);
	});
});

describe("a GitHub Copilot account model list Atomic can't fetch", () => {
	it("keeps the built-in models to choose from but picks none by itself, and stops a turn without a chosen model", async () => {
		stubNetwork({ list: unavailable });
		const modelRuntime = await refreshed(KEY);

		assert.ok(providerModelIds(modelRuntime).includes(CATALOG_MODEL_ID));
		const initial = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime });
		assert.equal(initial.model, undefined);
		const { session: created, modelFallbackMessage } = await session(modelRuntime);
		try {
			assert.ok(isUnknownModel(created.model), `started on ${created.model?.provider}/${created.model?.id}`);
			assertMentions(modelFallbackMessage, FETCH_CAUSE_AND_FIX);
			await assert.rejects(created.prompt("hello"), unfetchedList);
			assert.deepEqual(chatRequests, []);
		} finally {
			await created.dispose();
		}
	});

	it("runs a chosen built-in model, and names the unfetched list when Copilot refuses it", async () => {
		stubNetwork({ list: unavailable, chat: modelNotSupported });
		const modelRuntime = await refreshed(KEY);

		const result = await modelRuntime.completeSimple(modelRuntime.getModel(PROVIDER, CATALOG_MODEL_ID)!, {
			messages: [{ role: "user", content: "hello", timestamp: 0 }],
		});

		assert.equal(chatRequests.length > 0, true);
		assert.equal(result.stopReason, "error");
		assertMentions(result.errorMessage, [CATALOG_MODEL_ID, ...FETCH_CAUSE_AND_FIX]);
	});

	it("reads the list again on the next message, and runs that turn on a model the list contains once it reads", async () => {
		stubNetwork({ list: unavailable });
		const modelRuntime = await refreshed(KEY);
		const { session: created } = await session(modelRuntime, undefined, { defaultThinkingLevel: "low" });
		try {
			await assert.rejects(created.prompt("hello"), unfetchedList);
			assert.deepEqual(chatRequests, []);

			// Copilot answers again: the next message reads the list, and nothing kept the failure. (The model call
			// itself is refused at once, so the turn ends without retries.)
			stubNetwork({ chat: modelNotSupported });
			await created.prompt("hello again");

			assert.deepEqual(modelRuntime[accountModelListProblems](), []);
			const model = created.model;
			assert.ok(model && ACCOUNT_IDS.includes(model.id), `ran on ${model?.id}`);
			assert.ok(chatRequests.length > 0, "the turn never reached the model");
			// The configured default level, as a new session on this model starts at, not Atomic's built-in one.
			assert.notEqual(clampThinkingLevel(model, "low"), clampThinkingLevel(model, "medium"));
			assert.equal(created.thinkingLevel, clampThinkingLevel(model, "low"));
		} finally {
			await created.dispose();
		}
	});

	it("stops a turn on a model the list, read again, doesn't offer, and names models it does offer", async () => {
		// A fresh interactive start picks a built-in default before any read; the read then fails, and later answers.
		const unlisted = Object.keys(GITHUB_COPILOT_MODELS).find((id) => !ACCOUNT_IDS.includes(id)) ?? "";
		stubNetwork({ list: unavailable });
		const modelRuntime = await refreshed(KEY);
		const { session: created } = await session(modelRuntime, modelRuntime.getModel(PROVIDER, unlisted));
		try {
			stubNetwork({ chat: modelNotSupported });

			const notOffered = (error: unknown): boolean => {
				assert.equal((error as { code?: unknown }).code, "model_not_in_account_list");
				assertMentions((error as Error).message, [unlisted, "/model", ...ACCOUNT_IDS]);
				return true;
			};
			await assert.rejects(created.prompt("hello"), notOffered);
			assert.deepEqual(modelRuntime[accountModelListProblems](), []);
			// The next message on the same model stops the same way, though the list needs no reading again.
			await assert.rejects(created.prompt("hello again"), notOffered);
			assert.deepEqual(chatRequests, []);
		} finally {
			await created.dispose();
		}
	});

	it("stops waiting for the read once the session closes, even while the read loads its configuration", async () => {
		stubNetwork({ list: unavailable });
		const modelRuntime = await refreshed(KEY);
		const { session: created } = await session(modelRuntime);
		const loading = vi.spyOn(ModelConfig, "load").mockImplementation(() => new Promise(() => {}));

		const turn = created.prompt("hello").then(
			() => undefined,
			(error: unknown) => error,
		);
		await vi.waitFor(() => assert.ok(loading.mock.calls.length > 0, "the turn never read the list again"), {
			timeout: 10_000,
		});
		await created.dispose();

		assert.equal(((await turn) as { code?: unknown } | undefined)?.code, "SessionClosed");
		assert.ok(isUnknownModel(created.model), `started on ${created.model?.provider}/${created.model?.id}`);
	});
});

describe("GitHub Copilot model lists that behave as before", () => {
	it("picks a model the account's list contains", async () => {
		const modelRuntime = await refreshed(KEY);

		const initial = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime });
		assert.ok(initial.model && ACCOUNT_IDS.includes(initial.model.id), `picked ${initial.model?.id}`);
		assert.equal(initial.fallbackMessage, undefined);
		const { session: created, modelFallbackMessage } = await session(modelRuntime);
		try {
			assert.ok(created.model && ACCOUNT_IDS.includes(created.model.id), `picked ${created.model?.id}`);
			assert.equal(modelFallbackMessage, undefined);
		} finally {
			await created.dispose();
		}
	});

	it("keeps the built-in models and their default when Copilot refuses the token (HTTP 401)", async () => {
		stubNetwork({ list: () => new Response("refused", { status: 401 }) });
		const modelRuntime = await refreshed(KEY);

		assert.deepEqual(modelRuntime[accountModelListProblems](), []);
		const initial = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime });
		assert.equal(initial.model?.provider, PROVIDER);
	});

	it("keeps offering the catalog when only the catalog refresh fails, for a token that saves no list", async () => {
		vi.stubEnv("COPILOT_GITHUB_TOKEN", "github_pat_from_the_environment");
		stubNetwork({ catalog: () => Promise.reject(new TypeError("fetch failed")) });
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.create(join(agentDir, "auth.json")),
			modelsPath: join(agentDir, "models.json"),
			allowModelNetwork: false,
		});
		const result = await modelRuntime.refresh({ providers: [PROVIDER], allowNetwork: true });

		assert.match(result.errors.get(PROVIDER)?.message ?? "", /fetch failed/);
		assert.deepEqual(modelRuntime[accountModelListProblems](), []);
		const initial = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime });
		assert.equal(initial.model?.provider, PROVIDER);
	});
});
