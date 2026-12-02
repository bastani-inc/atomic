import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	getSystemMessageText,
	type Model,
} from "@bastani/atomic-ai/compat";
import { afterEach, beforeEach, test, vi } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { makeTempDirectory, removeTempDirectory } from "../../../test/helpers/runtime.js";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { resetStorageHomeCacheForTests } from "../src/core/storage/file-identity.ts";
import { buildSessionMemoryGuideline } from "../src/core/system-prompt.ts";
import { createHarness, type Harness } from "./test-harness.js";
import { createTestResourceLoader } from "./utilities.js";

/** How long a prompt may take to reach the lookup it waits for: its preparation runs in memory. */
const PROMPT_PREPARATION_TIMEOUT_MS = 10_000;

interface HeldListing {
	readonly path: string;
	readonly reached: PromiseWithResolvers<void>;
	readonly released: PromiseWithResolvers<void>;
}

/**
 * Every directory listed with a blocking call and without one, as a resolved path, and a directory whose non-blocking
 * listing waits until the test lets it go on.
 */
const listings = vi.hoisted(() => ({
	blocking: [] as string[],
	nonBlocking: [] as string[],
	held: undefined as HeldListing | undefined,
}));

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		opendirSync: (...args: Parameters<typeof fs.opendirSync>) => {
			listings.blocking.push(resolve(String(args[0])));
			return fs.opendirSync(...args);
		},
	};
});

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		opendir: async (...args: Parameters<typeof fs.opendir>) => {
			const path = resolve(String(args[0]));
			listings.nonBlocking.push(path);
			const held = listings.held;
			if (held?.path === path) {
				held.reached.resolve();
				await held.released.promise;
			}
			return fs.opendir(...args);
		},
	};
});

let root: string;
let harness: Harness | undefined;
const cleanups: (() => void | Promise<void>)[] = [];
const previousAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;

beforeEach(() => {
	root = makeTempDirectory("atomic-first-prompt-owner-scan-");
	listings.blocking.length = 0;
	listings.nonBlocking.length = 0;
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	if (harness) {
		await harness.session.dispose();
		harness.cleanup();
		harness = undefined;
	}
	listings.held = undefined;
	if (previousAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = previousAgentDir;
	removeTempDirectory(root);
});

/**
 * Uses an agent directory whose parent claims a shared store for an owner that is gone, beside other directories:
 * finding where its sessions are stored lists every entry of the parent.
 */
function useAgentDirBesideGoneOwner(): { readonly parent: string; readonly agentDir: string } {
	const parent = resolve(root, "parent");
	const agentDir = join(parent, "agent");
	mkdirSync(agentDir, { recursive: true });
	for (const sibling of ["one", "two", "three"]) mkdirSync(join(parent, sibling));
	writeFileSync(
		join(parent, ".atomic-storage-parent-owner"),
		`${JSON.stringify({ path: join(parent, "gone"), identity: "1:1" })}\n`,
	);
	process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
	return { parent, agentDir };
}

/** Makes the non-blocking listing of `path` wait until the test ends. */
function holdListing(path: string): HeldListing {
	const held: HeldListing = { path, reached: Promise.withResolvers(), released: Promise.withResolvers() };
	listings.held = held;
	cleanups.push(() => held.released.resolve());
	return held;
}

/** A session made as Atomic makes one, with `tools`, whose model records the system prompt of each request. */
async function openSession(tools: string[]): Promise<{ readonly session: AgentSession; readonly prompts: string[] }> {
	const prompts: string[] = [];
	const base = getFixtureModel("anthropic", "claude-sonnet-4-5")!;
	const model: Model<"anthropic-messages"> = { ...base, provider: "owner-scan", id: "claude", name: "Claude" };
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider("owner-scan", {
		api: base.api,
		baseUrl: base.baseUrl,
		apiKey: "fixture-key",
		models: [model],
		streamSimple: (_model, context) => {
			prompts.push(systemPromptOf(context));
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "done" }],
				api: base.api,
				provider: "owner-scan",
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
			return stream;
		},
	});
	cleanups.push(() => runtime.unregisterProvider("owner-scan"));
	const { session } = await createAgentSession({
		cwd: root,
		modelRuntime: runtime,
		model,
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
		sessionManager: SessionManager.inMemory(),
		resourceLoader: createTestResourceLoader(),
		builtins: { subagents: false, intercom: false, mcp: false, "web-access": false },
		tools,
	});
	cleanups.push(() => session.dispose());
	return { session, prompts };
}

function systemPromptOf(context: Context | undefined): string {
	return (context?.messages ?? [])
		.flatMap((message) => (message.role === "system" ? [getSystemMessageText(message)] : []))
		.join("\n");
}

function sessionMemoryOf(prompt: string): string {
	const start = prompt.indexOf("**Session memory**");
	assert.ok(start >= 0, prompt);
	return prompt.slice(start, prompt.indexOf("\n- ", start));
}

/** The guideline as building the prompt found it before #6974: with blocking calls, nothing cached yet. */
function guidelineFoundWithBlockingCalls(tools: readonly string[], cwd: string): string | undefined {
	resetStorageHomeCacheForTests();
	return buildSessionMemoryGuideline(tools, cwd, "section");
}

function defaultDatabaseLine(agentDir: string): string {
	return `  - Only as a fallback, and by default: sessions are in the SQLite file \`${join(agentDir, "workflows", "journal.sqlite")}\`, which \`rg\` cannot read.`;
}

test("finds where sessions are stored without blocking the event loop on the first prompt (#6974)", async () => {
	// The harness finds where the agent directory it starts with stores sessions; the prompt has to find this one.
	harness = await createHarness({ responses: ["first", "second"], resourceLoader: createTestResourceLoader() });
	const { parent, agentDir } = useAgentDirBesideGoneOwner();

	await harness.session.prompt("first");
	await harness.session.prompt("second");

	assert.deepEqual(
		listings.blocking.filter((path) => path === parent),
		[],
	);
	assert.deepEqual(
		listings.nonBlocking.filter((path) => path === parent),
		[parent],
	);
	const guideline = sessionMemoryOf(systemPromptOf(harness.faux.contexts[0]));
	assert.ok(guideline.includes(defaultDatabaseLine(agentDir)), guideline);
	assert.equal(guideline, guidelineFoundWithBlockingCalls(harness.session.getActiveToolNames(), harness.tempDir));
});

test("creating a session waits for where sessions are stored, so no turn of it looks with blocking calls (#6975)", async () => {
	const { parent, agentDir } = useAgentDirBesideGoneOwner();
	const held = holdListing(parent);
	let created = false;
	const opening = openSession(["read"]).then((opened) => {
		created = true;
		return opened;
	});
	await held.reached.promise;
	await new Promise((settle) => setImmediate(settle));
	assert.equal(created, false);
	held.released.resolve();
	const { session, prompts } = await opening;

	assert.ok(session.systemPrompt.includes(defaultDatabaseLine(agentDir)));
	await session.sendCustomMessages(
		[{ customType: "task-notice", content: [{ type: "text", text: "task finished" }], display: true }],
		{ triggerTurn: true, persistWhenStreaming: true },
	);
	await vi.waitFor(() => assert.equal(prompts.length, 1), { timeout: PROMPT_PREPARATION_TIMEOUT_MS });
	await session.agent.waitForIdle();
	await session.prompt("first");

	assert.deepEqual(
		listings.blocking.filter((path) => path === parent),
		[],
	);
	assert.deepEqual(
		listings.nonBlocking.filter((path) => path === parent),
		[parent],
	);
	assert.equal(prompts.length, 2);
	for (const prompt of prompts) assert.ok(sessionMemoryOf(prompt).includes(defaultDatabaseLine(agentDir)), prompt);
	assert.equal(sessionMemoryOf(prompts[1]!), guidelineFoundWithBlockingCalls(session.getActiveToolNames(), root));
});

test("stopping or closing a directly constructed AgentSession does not wait for the lookup its first prompt waits for (#6974)", async () => {
	harness = await createHarness({ responses: ["first"], resourceLoader: createTestResourceLoader() });
	const { parent } = useAgentDirBesideGoneOwner();
	const held = holdListing(parent);
	const answered = harness.session.prompt("first").then(
		() => undefined,
		(error: unknown) => error,
	);
	await held.reached.promise;
	const preparing = harness.session as unknown as { readonly _isPreparingRun: false | "user" | "custom" };
	assert.equal(preparing._isPreparingRun, "user");

	await harness.session.abort();
	await harness.session.dispose();

	assert.equal(((await answered) as { readonly code?: string } | undefined)?.code, "SessionClosed");
	assert.deepEqual(harness.faux.contexts, []);
});

test("a prompt does not wait for a lookup whose result a blocking lookup has already found (#6974)", async () => {
	harness = await createHarness({ responses: ["first"], resourceLoader: createTestResourceLoader() });
	const { parent, agentDir } = useAgentDirBesideGoneOwner();
	holdListing(parent);
	assert.ok(harness.session.systemPrompt.includes(defaultDatabaseLine(agentDir)));

	await harness.session.prompt("first");

	assert.equal(harness.faux.contexts.length, 1);
	assert.ok(sessionMemoryOf(systemPromptOf(harness.faux.contexts[0])).includes(defaultDatabaseLine(agentDir)));
});

test("a directly constructed AgentSession whose prompt never names where sessions are stored does not wait to find it (#6974)", async () => {
	harness = await createHarness({
		responses: ["first"],
		resourceLoader: createTestResourceLoader(),
		baseToolsOverride: {},
	});
	const { parent } = useAgentDirBesideGoneOwner();
	holdListing(parent);

	await harness.session.prompt("first");

	assert.equal(harness.faux.contexts.length, 1);
	const prompt = systemPromptOf(harness.faux.contexts[0]);
	assert.ok(!prompt.includes("**Session memory**"), prompt);
	assert.deepEqual(
		listings.blocking.filter((path) => path === parent),
		[],
	);
});
