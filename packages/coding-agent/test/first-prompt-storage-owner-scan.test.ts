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
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { resetStorageHomeCacheForTests } from "../src/core/storage/file-identity.ts";
import { buildSessionMemoryGuideline } from "../src/core/system-prompt.ts";
import { createHarness, type Harness } from "./test-harness.js";
import { createTestResourceLoader } from "./utilities.js";

/**
 * Every directory listed with a blocking call and without one, as a resolved path, and a directory whose non-blocking
 * listing waits until the test lets it go on.
 */
const listings = vi.hoisted(() => ({
	blocking: [] as string[],
	nonBlocking: [] as string[],
	held: undefined as { readonly path: string; readonly released: Promise<void> } | undefined,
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
			if (listings.held?.path === path) await listings.held.released;
			return fs.opendir(...args);
		},
	};
});

let root: string;
let harness: Harness | undefined;
const cleanups: (() => void)[] = [];
const previousAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;

beforeEach(() => {
	root = makeTempDirectory("atomic-first-prompt-owner-scan-");
	listings.blocking.length = 0;
	listings.nonBlocking.length = 0;
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	harness?.cleanup();
	harness = undefined;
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
	const { parent, agentDir } = useAgentDirBesideGoneOwner();
	harness = await createHarness({ responses: ["first", "second"], resourceLoader: createTestResourceLoader() });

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

test("a first prompt sent while the session's own lookup is still running waits for it (#6974)", async () => {
	const { parent, agentDir } = useAgentDirBesideGoneOwner();
	let release = (): void => {};
	listings.held = { path: parent, released: new Promise<void>((resolve) => (release = resolve)) };
	cleanups.push(() => release());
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
		tools: ["read"],
	});
	cleanups.push(() => session.dispose());

	const answered = session.prompt("first");
	await new Promise((settle) => setImmediate(settle));
	assert.deepEqual(prompts, []);
	release();
	await answered;

	assert.deepEqual(
		listings.blocking.filter((path) => path === parent),
		[],
	);
	assert.deepEqual(
		listings.nonBlocking.filter((path) => path === parent),
		[parent],
	);
	assert.equal(prompts.length, 1);
	const guideline = sessionMemoryOf(prompts[0]!);
	assert.ok(guideline.includes(defaultDatabaseLine(agentDir)), guideline);
	assert.equal(guideline, guidelineFoundWithBlockingCalls(session.getActiveToolNames(), root));
});
