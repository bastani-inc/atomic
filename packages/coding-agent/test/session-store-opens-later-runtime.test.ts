/**
 * A runtime whose first session started on a provisional store while its selected store opens: a session switch waits
 * for that store, and a turn's provider request waits for an open in flight, so the turn's tools see the store.
 */
import assert from "node:assert/strict";
import { fauxAssistantMessage, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { test } from "vitest";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { SessionManager } from "../src/core/session-manager.js";
import { resolveSessionStore } from "../src/core/session-storage.js";
import { bindSessionStoreLater } from "../src/core/session-store-binding.ts";
import type { SessionStore } from "../src/core/storage/session/types.js";
import { useSessionRuntimeFixture } from "./session-runtime-fixture.ts";

const fixture = useSessionRuntimeFixture();

async function deferredRuntime() {
	const agentDir = fixture.sandbox.path("agent");
	const faux = registerFauxProvider();
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		api: model.api,
		models: [
			{
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			},
		],
	});
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			modelRuntime,
			model,
			resourceLoaderOptions: {
				builtinPackagePaths: [],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		});
		return {
			...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const provisional = await resolveSessionStore(fixture.sandbox.root, { agentDir, sessionStore: { kind: "memory" } });
	fixture.cleanups.push(() => provisional.close());
	const manager = await SessionManager.create(provisional, fixture.sandbox.root);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let selected: SessionStore | undefined;
	bindSessionStoreLater(manager, {
		open: async () => {
			await gate;
			selected = await fixture.storeFor(fixture.sqliteSelection("selected"));
			return selected;
		},
	});
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: fixture.sandbox.root,
		agentDir,
		sessionManager: manager,
		interactive: true,
	});
	fixture.cleanups.push(async () => {
		await runtime.dispose();
		faux.unregister();
	});
	return { runtime, faux, manager, release, selected: () => selected };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a new session waits for the selected store, and starts there once it opens", async () => {
	const { runtime, manager, release, selected } = await deferredRuntime();
	let switched = false;
	const switching = runtime.newSession().then(() => {
		switched = true;
	});
	await tick();
	assert.equal(switched, false, "the switch waits for the store");
	release();
	await switching;
	assert.equal(manager.getSessionStore(), selected(), "the first session moved to the selected store");
	assert.equal(runtime.session.sessionManager.getSessionStore(), selected(), "the new session lives there too");
});

test("a turn's provider request waits for the selected store's open in flight", async () => {
	const { runtime, faux, manager, release, selected } = await deferredRuntime();
	let payloadPrepared = false;
	faux.setResponses([
		async (_context, options, _state, requestModel) => {
			await options?.onPayload?.({}, requestModel);
			payloadPrepared = true;
			return fauxAssistantMessage("done");
		},
	]);
	const turn = runtime.session.prompt("hello");
	await tick();
	assert.equal(payloadPrepared, false, "the request waits while the store opens");
	release();
	await turn;
	assert.equal(payloadPrepared, true);
	assert.equal(manager.getSessionStore(), selected(), "the session moved before the request went out");
});
