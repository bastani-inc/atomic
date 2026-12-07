/**
 * #7111: a session's memory belongs to it while it is loaded, and to nothing once it is released. Releasing a session
 * frees what it held at once, rehydrating it brings the same amount back, and doing both over and over, or for session
 * after session, leaves the engine's heap where it was.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, test } from "vitest";
import { collectEverythingTracked, trackCollection } from "../../../test/helpers/collect-garbage.js";
import type { AgentSession } from "../src/core/agent-session.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ToolDefinition } from "../src/core/extensions/index.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";

/**
 * Turns of the session released and rehydrated: each a tool call whose result is {@link TOOL_OUTPUT_BYTES}. Few enough
 * that the session's context never fills up, so the whole session is what a rehydration loads.
 */
const TURNS = 5;
const TOOL_OUTPUT_BYTES = 20 * 1024;
/** Releases and rehydrations of that session. */
const CYCLES = 30;
/** Cycles before the heap is first measured, while the engine still compiles code it runs for the first time. */
const WARM_CYCLES = 10;
/** What the released heap may differ by between cycle {@link WARM_CYCLES} and the last: about 2 KB per cycle. */
const CYCLE_DRIFT_BYTES = 100 * 1024;
/** What one rehydration may differ from another by in what it brings back. */
const RELOAD_SPREAD_BYTES = 64 * 1024;
/**
 * Distinct sessions created, prompted and released in each of two rounds, after {@link WARM_SESSIONS} more to warm up.
 * The SQLite store keeps 10 seconds of write-lock statistics, so the heap is compared between the ends of two equal
 * rounds rather than with the warm-up's end.
 */
const SESSIONS = 150;
const WARM_SESSIONS = 50;
/**
 * What the second round's sessions may add to the heap together: 10 KB each, a sixth of the 60 KB of tool output one
 * of them holds while it is loaded. The engine's own records of code it compiled vary by a few KB per session.
 */
const SESSIONS_DRIFT_BYTES = SESSIONS * 10 * 1024;
/** Collections whose least heap in use is taken as the heap a measurement holds. */
const HEAP_SAMPLES = 3;

/** A full collection that also frees what V8 keeps only until it is short of memory, as a heap snapshot's does. */
function collectGarbage(): void {
	v8.setFlagsFromString("--expose-gc");
	try {
		(vm.runInNewContext("gc") as (options: object) => void)({
			type: "major",
			execution: "sync",
			flavor: "last-resort",
		});
	} finally {
		v8.setFlagsFromString("--no-expose-gc");
	}
}

/**
 * The heap that data holds after full collections: the code and trusted spaces are left out, as the engine compiles
 * code for paths it runs for the first time and keeps it whatever the sessions do.
 *
 * It first waits for the model catalog refreshes sessions start in the background (opening one registers its
 * provider) to finish. Such a refresh reads every provider's model file; under heavy I/O those reads queue in libuv's
 * thread pool, and while they wait their promises and abort signals, about 300 KB, would be counted as the session's.
 */
async function retainedDataBytes(modelRuntime: ModelRuntime): Promise<number> {
	await modelRuntime.whenRegistrationRefreshesSettled();
	let least = Number.POSITIVE_INFINITY;
	for (let sample = 0; sample < HEAP_SAMPLES; sample++) {
		await new Promise((resolve) => setTimeout(resolve, 50));
		collectGarbage();
		collectGarbage();
		const data = v8
			.getHeapSpaceStatistics()
			.filter((space) => !/code|trusted/.test(space.space_name))
			.reduce((sum, space) => sum + space.space_used_size, 0);
		least = Math.min(least, data);
	}
	return least;
}

const outputTool: ToolDefinition = {
	name: "output",
	label: "output",
	description: "Returns a large text output.",
	parameters: Type.Object({ turn: Type.Number() }),
	async execute(_toolCallId, params) {
		return { content: [{ type: "text", text: `${params.turn} ${"o".repeat(TOOL_OUTPUT_BYTES)}` }], details: {} };
	},
};

/** A session's messages as role and text, with each tool result's first word, which names its turn. */
function conversation(session: AgentSession): string[] {
	return session.messages.map((message) => {
		const content = "content" in message ? message.content : undefined;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.map((part) =>
								part.type === "text"
									? part.text
									: part.type === "toolCall"
										? `${part.name}(${JSON.stringify(part.arguments)})`
										: part.type,
							)
							.join(" ")
					: "";
		return `${message.role}: ${message.role === "toolResult" ? text.split(" ")[0] : text}`;
	});
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function host() {
	const directory = join(tmpdir(), `atomic-release-memory-${process.pid}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(directory, { recursive: true });
	// The test model's simulated prompt cache keeps each session's last prompt; a real provider keeps nothing here.
	const previousRetention = process.env.ATOMIC_CACHE_RETENTION;
	process.env.ATOMIC_CACHE_RETENTION = "none";
	const faux = registerFauxProvider();
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(directory, "models.json") });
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
	const database = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	const store = await SqlSessionStore.open(database);
	const services = await createAgentSessionServices({
		cwd: directory,
		agentDir: directory,
		modelRuntime,
		resourceLoaderOptions: { builtinPackagePaths: [], noSkills: true, noPromptTemplates: true, noThemes: true },
	});
	cleanups.push(async () => {
		await store.close();
		await database.close();
		faux.unregister();
		if (previousRetention === undefined) delete process.env.ATOMIC_CACHE_RETENTION;
		else process.env.ATOMIC_CACHE_RETENTION = previousRetention;
		rmSync(directory, { recursive: true, force: true });
	});
	const prompt = async (session: AgentSession, turn: number) => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("output", { turn })], { stopReason: "toolUse" }),
			fauxAssistantMessage(`answer ${turn}`),
		]);
		await session.prompt(`question ${turn}`);
	};
	return { directory, store, services, model, modelRuntime, prompt };
}

describe("a session's memory across release and rehydration (#7111)", () => {
	test("release frees what a session held, and each rehydration brings the same back, cycle after cycle", async () => {
		const { directory, store, services, model, modelRuntime, prompt } = await host();
		const createRuntime: CreateAgentSessionRuntimeFactory = async (options) => {
			const created = await createAgentSessionFromServices({
				services: options.services ?? services,
				sessionManager: options.sessionManager,
				sessionStartEvent: options.sessionStartEvent,
				model,
				customTools: [outputTool],
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: directory,
			agentDir: directory,
			sessionManager: await SessionManager.create(store, directory),
		});
		cleanups.push(() => runtime.dispose());
		for (let turn = 0; turn < TURNS; turn++) await prompt(runtime.session, turn);
		const sessionId = runtime.session.sessionId;
		const history = conversation(runtime.session);
		assert.equal(
			history.filter((message) => message.startsWith("toolResult:")).length,
			TURNS,
			"the whole session is loaded",
		);
		await runtime.session.release();

		const rehydrated = trackCollection();
		const released: number[] = [];
		const reloaded: number[] = [];
		const cycle = async () => {
			released.push(await retainedDataBytes(modelRuntime));
			const session = await runtime.rehydrate(sessionId);
			assert.deepEqual(conversation(session), history, "the rehydrated session has every message back, in order");
			rehydrated.track(session);
			rehydrated.track(session.agent);
			rehydrated.track(session.sessionManager);
			reloaded.push(await retainedDataBytes(modelRuntime));
			await session.release();
		};
		for (let count = 0; count < CYCLES; count++) await cycle();

		await collectEverythingTracked(rehydrated);
		assert.deepEqual(rehydrated.uncollected(), [], "every released session, agent and session manager is collected");
		const drift = released.at(-1)! - released[WARM_CYCLES]!;
		assert.ok(drift < CYCLE_DRIFT_BYTES, `the released heap grew ${drift} bytes over ${CYCLES - WARM_CYCLES} cycles`);
		const held = reloaded.slice(WARM_CYCLES).map((bytes, index) => bytes - released[WARM_CYCLES + index]!);
		const spread = Math.max(...held) - Math.min(...held);
		assert.ok(
			Math.min(...held) > (TURNS * TOOL_OUTPUT_BYTES) / 4,
			`a rehydrated session held ${Math.min(...held)} bytes`,
		);
		assert.ok(
			spread < RELOAD_SPREAD_BYTES,
			`rehydrations held between ${Math.min(...held)} and ${Math.max(...held)} bytes`,
		);
	}, 600_000);

	test("session after session released leaves nothing of them on the heap", async () => {
		const { directory, store, services, model, modelRuntime, prompt } = await host();
		const open = async () =>
			createAgentSessionFromServices({
				services,
				sessionManager: await SessionManager.create(store, directory),
				model,
				customTools: [outputTool],
			});
		// The session that first binds the shared services' extensions stays open, as an app's main session does.
		const main = (await open()).session;
		cleanups.push(() => main.dispose());
		const sessions = trackCollection();
		const runAndRelease = async () => {
			const { session } = await open();
			for (let turn = 0; turn < 3; turn++) await prompt(session, turn);
			sessions.track(session);
			await session.release();
		};
		for (let index = 0; index < WARM_SESSIONS + SESSIONS; index++) await runAndRelease();
		const first = await retainedDataBytes(modelRuntime);
		for (let index = 0; index < SESSIONS; index++) await runAndRelease();
		const second = await retainedDataBytes(modelRuntime);
		await collectEverythingTracked(sessions);
		assert.deepEqual(sessions.uncollected(), [], "every released session is collected");
		assert.ok(
			second - first < SESSIONS_DRIFT_BYTES,
			`${SESSIONS} more released sessions left ${second - first} bytes`,
		);
	}, 600_000);
});
