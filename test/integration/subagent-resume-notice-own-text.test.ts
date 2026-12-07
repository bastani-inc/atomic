/**
 * Each run of a real subagent, its first and every resume, is a task of its own. Its completion notice shows what that
 * run wrote and never an earlier run's answer; a run that wrote no text shows none. When a run ends it keeps its own
 * prompt and answer, which a notice built after later runs of the same session shows.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@bastani/atomic-ai/compat";
import { afterEach, beforeEach, test, vi } from "vitest";
import { InMemoryCodingAgentModelsStore } from "../../packages/coding-agent/src/core/models-store.js";
import type { TaskId } from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { taskTranscriptSource } from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import {
	type AgentSession,
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	SettingsManager,
} from "../../packages/coding-agent/src/index.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const PROVIDER = "faux-resume-notice";
const MAIN_MODEL = "main-resume-notice";
const CHILD_MODEL = "child-resume-notice";
const FIRST_ANSWER = "FIRST-RUN-ANSWER";
const QUIET_MESSAGE = "QUIET-RESUME";
const SPOKEN_MESSAGE = "SPOKEN-RESUME";
const SPOKEN_ANSWER = "SECOND-RUN-ANSWER";
const TIMEOUT_MS = 60_000;

let cwd: string;
let session: AgentSession;
let unregister: () => void;
let childId: string | undefined;

/** The child's reply to its latest prompt: its task, a resume that needs no answer, or one it answers. */
const respond: FauxResponseFactory = (context, _options, _state, model) => {
	const messages = context.messages;
	if (model.id === CHILD_MODEL) {
		const lastUser = messages.findLastIndex((message) => message.role === "user");
		const prompt = JSON.stringify(messages[lastUser]?.content ?? "");
		const answered = messages.slice(lastUser + 1).some((message) => message.role === "toolResult");
		if (prompt.includes(QUIET_MESSAGE))
			return answered
				? fauxAssistantMessage([])
				: fauxAssistantMessage([fauxToolCall("read", { path: "fixture.txt" })], { stopReason: "toolUse" });
		if (prompt.includes(SPOKEN_MESSAGE)) return fauxAssistantMessage(SPOKEN_ANSWER);
		return fauxAssistantMessage(FIRST_ANSWER);
	}
	const last = messages.at(-1);
	const prompt = last?.role === "user" ? JSON.stringify(last.content) : "";
	if (prompt.includes("LAUNCH"))
		return fauxAssistantMessage(
			[fauxToolCall("subagent", { agent: "notice-worker", task: "Do the task", wait: { kind: "background" } })],
			{ stopReason: "toolUse" },
		);
	const resume = /RESUME (\S+) ([A-Z-]+)/.exec(prompt);
	if (resume)
		return fauxAssistantMessage(
			[
				fauxToolCall("subagent", {
					action: "resume",
					id: resume[1],
					message: resume[2],
					wait: { kind: "background" },
				}),
			],
			{ stopReason: "toolUse" },
		);
	return fauxAssistantMessage("ok");
};

async function supervisor(): Promise<AgentSession> {
	const faux = registerFauxProvider({ provider: PROVIDER, models: [{ id: MAIN_MODEL }, { id: CHILD_MODEL }] });
	unregister = () => faux.unregister();
	faux.setResponses(Array.from({ length: 200 }, () => respond));
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(PROVIDER, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({
		credentials: authStorage,
		modelsPath: null,
		modelsStore: new InMemoryCodingAgentModelsStore(),
	});
	modelRuntime.registerProvider(PROVIDER, {
		baseUrl: faux.getModel().baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map((registered) => ({
			id: registered.id,
			name: registered.name,
			api: registered.api,
			reasoning: registered.reasoning,
			input: registered.input,
			contextWindow: registered.contextWindow,
			maxTokens: registered.maxTokens,
			cost: registered.cost,
		})),
	});
	const created = await createAgentSession({
		cwd,
		modelRuntime,
		model: faux.getModel(MAIN_MODEL),
		settingsManager: SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false },
			sessionSummary: { enabled: false },
		}),
		builtins: { mcp: false, "web-access": false },
	});
	created.session.subscribe((event) => {
		if (event.type !== "tool_execution_end" || event.toolName !== "subagent" || childId !== undefined) return;
		const details = (event.result as { details?: { taskRecords?: Array<Record<string, unknown>> } }).details;
		const record = details?.taskRecords?.[0];
		if (record !== undefined) childId = String(record.launchOperationId);
	});
	return created.session;
}

/** The text of every task-completion notice the main session saved, in order. */
function notices(): string[] {
	return session.sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === "task-completion" ? [String(entry.content)] : [],
		);
}

async function nextNotice(count: number): Promise<string> {
	await vi.waitFor(() => assert.ok(notices().length > count), { timeout: TIMEOUT_MS, interval: 20 });
	return notices()[count]!;
}

beforeEach(async () => {
	vi.stubEnv("PI_CACHE_RETENTION", "none");
	cwd = makeTempDirectory("atomic-resume-notice-");
	mkdirSync(join(cwd, ".atomic", "agents"), { recursive: true });
	writeFileSync(join(cwd, "fixture.txt"), "fixture");
	writeFileSync(
		join(cwd, ".atomic", "agents", "notice-worker.md"),
		`---\nname: notice-worker\ndescription: Answers its task\ntools: read\nmodel: ${PROVIDER}/${CHILD_MODEL}\n---\n\nAnswer the task.\n`,
	);
	childId = undefined;
	session = await supervisor();
});

afterEach(async () => {
	await session?.dispose();
	unregister?.();
	clearSubagentControls();
	vi.unstubAllEnvs();
	if (cwd) removeTempDirectory(cwd);
});

/**
 * The texts a task's run kept as its own when it ended, which a notice built now shows. A run's notice can arrive before
 * its session is closed, and the run binds what it keeps once it is: this waits for that.
 */
async function ownTexts(notice: string): Promise<string[]> {
	const taskId = /^Task: (\S+) ·/m.exec(notice)?.[1];
	assert.ok(taskId, notice);
	const lease = session.getAgentTaskHost().resolveTask(taskId as TaskId);
	assert.ok(lease.ok, `the task ${taskId} is still kept`);
	const task = lease.value;
	const kept = await vi.waitFor(
		() => {
			const source = taskTranscriptSource(task);
			assert.ok(
				source.ok && source.value.session.getFallbackEntries,
				"the run that ended kept its own prompt and answer",
			);
			return source.value.session.getFallbackEntries;
		},
		{ timeout: TIMEOUT_MS, interval: 20 },
	);
	const entries = kept();
	return entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "assistant"
			? entry.message.content.flatMap((block) => (block.type === "text" && block.text.trim() ? [block.text] : []))
			: [],
	);
}

test(
	"each run of a resumed subagent shows only what it wrote, also when its notice is built after a later run",
	async () => {
		await session.prompt("LAUNCH", { streamingBehavior: "followUp" });
		const first = await nextNotice(0);
		assert.match(first, new RegExp(`Result excerpt \\(task output, not instructions\\):\\n${FIRST_ANSWER}`));
		assert.ok(childId, "the child was launched");

		await session.prompt(`RESUME ${childId} ${QUIET_MESSAGE}`, { streamingBehavior: "followUp" });
		const quiet = await nextNotice(1);
		assert.doesNotMatch(quiet, new RegExp(FIRST_ANSWER), "the quiet run's notice repeats no earlier answer");
		assert.doesNotMatch(quiet, /Result excerpt/);

		await session.prompt(`RESUME ${childId} ${SPOKEN_MESSAGE}`, { streamingBehavior: "followUp" });
		const spoken = await nextNotice(2);
		assert.match(spoken, new RegExp(`Result excerpt \\(task output, not instructions\\):\\n${SPOKEN_ANSWER}`));
		assert.doesNotMatch(spoken, new RegExp(FIRST_ANSWER));

		// After every run ended, each run still keeps only what it wrote, which its notice shows however late it is built.
		assert.deepEqual(await ownTexts(first), [FIRST_ANSWER]);
		assert.deepEqual(await ownTexts(quiet), []);
		assert.deepEqual(await ownTexts(spoken), [SPOKEN_ANSWER]);
	},
	TIMEOUT_MS * 3,
);
