/**
 * What a finished subagent's chat offers through the task view: its own skills, as a build of its catalog when it
 * finished resolves them, and prompt templates that a caller of another finished child cannot change. Finished
 * children whose commands are the same share one copy of them, so these check that sharing never shows one child
 * another's commands.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@bastani/atomic-ai/compat";
import { afterAll, beforeAll, describe, test, vi } from "vitest";
import { InMemoryCodingAgentModelsStore } from "../../packages/coding-agent/src/core/models-store.js";
import { buildSkillCatalogAsync } from "../../packages/coding-agent/src/core/skill-catalog.js";
import { loadSkills } from "../../packages/coding-agent/src/core/skills.js";
import { getOwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import {
	ownerTaskViewSource,
	type TaskViewSource,
} from "../../packages/coding-agent/src/core/tasks/task-view-source.js";
import {
	type AgentSession,
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	SettingsManager,
} from "../../packages/coding-agent/src/index.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const PROVIDER = "faux-finished-commands";
const MAIN_MODEL = "main-finished-commands";
const CHILD_MODEL = "child-finished-commands";
const TIMEOUT_MS = 120_000;

let cwd: string;
let session: AgentSession;
let unregister: (() => void) | undefined;
let view: TaskViewSource | undefined;
/** Each launched child's task id, by its task name. */
const launches = new Map<string, string>();

/**
 * The text of the newest user message since the last answer that `pattern` matches, or "": a notice queued while the
 * request was prepared joins that request after the prompt it answers.
 */
function newestPrompt(messages: Parameters<FauxResponseFactory>[0]["messages"], pattern: RegExp): string {
	for (let index = messages.length - 1; index >= 0 && messages[index]!.role !== "assistant"; index--) {
		const message = messages[index]!;
		if (message.role === "user" && pattern.test(JSON.stringify(message.content)))
			return JSON.stringify(message.content);
	}
	return "";
}

const respond: FauxResponseFactory = (context, _options, _state, model) => {
	const messages = context.messages;
	if (model.id === CHILD_MODEL) return fauxAssistantMessage("done");
	const launch = /LAUNCH ([\w-]+)/.exec(newestPrompt(messages, /LAUNCH [\w-]+/));
	if (launch)
		return fauxAssistantMessage(
			[fauxToolCall("subagent", { agent: "finisher", task: `Do ${launch[1]}`, wait: { kind: "background" } })],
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
	const { session } = await createAgentSession({
		cwd,
		modelRuntime,
		model: faux.getModel(MAIN_MODEL),
		settingsManager: SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false },
			sessionSummary: { enabled: false },
		}),
	});
	session.subscribe((event) => {
		if (event.type !== "tool_execution_end" || event.toolName !== "subagent") return;
		const details = (event.result as { details?: { taskRecords?: Array<Record<string, unknown>> } }).details;
		for (const record of details?.taskRecords ?? []) {
			const name = /Do ([\w-]+)/.exec(String(record.title))?.[1];
			if (name !== undefined) launches.set(name, (record.ref as { taskId: string }).taskId);
		}
	});
	return session;
}

/** Launches child `name` in the background and waits until its task has finished and its session is cleaned up. */
async function launchAndFinish(name: string): Promise<string> {
	await session.prompt(`LAUNCH ${name}`, { streamingBehavior: "followUp" });
	let taskId: string | undefined;
	await vi.waitFor(
		() => {
			taskId = launches.get(name);
			assert.ok(taskId, `child ${name} was launched`);
			const store = getOwnerTaskStore(session);
			assert.ok(store, "the main session has a task store");
			view ??= ownerTaskViewSource(store);
			const record = store.tasks.find((task) => task.ref.taskId === taskId);
			assert.equal(record?.kind === "agent" ? record.execution.kind : undefined, "settled");
			// Its finished transcript, and the commands it keeps, are in place once its session is cleaned up.
			assert.equal(record?.cleanup.kind, "reaped");
		},
		{ timeout: TIMEOUT_MS, interval: 20 },
	);
	return taskId as string;
}

/** The candidate id the finished child's own catalog resolves `/skill:sample` to. */
function sampleCandidateId(taskId: string): string | undefined {
	const followed = view?.followTaskTranscript(taskId as never);
	const resolution = followed?.session?.commands?.().skills.resolve("sample");
	return resolution?.ok ? resolution.candidate.id : undefined;
}

/** The candidate id a catalog built now gives the project's `sample` skill. */
async function sampleCandidateIdNow(): Promise<string | undefined> {
	const file = join(cwd, ".atomic", "skills", "sample", "SKILL.md");
	const catalog = await buildSkillCatalogAsync(
		loadSkills({ cwd, agentDir: join(cwd, "no-agent-dir"), skillPaths: [], includeDefaults: true }).skills.filter(
			(loaded) => loaded.filePath === file,
		),
	);
	const resolution = catalog.resolve("sample");
	return resolution.ok ? resolution.candidate.id : undefined;
}

/** Points the project's `sample` skill directory at `target`'s copy. */
function pointSampleSkill(target: string): void {
	const link = join(cwd, ".atomic", "skills", "sample");
	rmSync(link, { force: true });
	// A junction on Windows, which needs no Developer Mode or elevation; elsewhere the type is ignored.
	symlinkSync(join(cwd, "store", target, "sample"), link, "junction");
}

describe("a finished subagent's chat commands", () => {
	beforeAll(async () => {
		cwd = makeTempDirectory("atomic-finished-commands-");
		for (const color of ["blue", "red"]) {
			mkdirSync(join(cwd, "store", color, "sample"), { recursive: true });
			writeFileSync(
				join(cwd, "store", color, "sample", "SKILL.md"),
				"---\nname: sample\ndescription: A sample skill\n---\n\nSay hello.\n",
			);
		}
		mkdirSync(join(cwd, ".atomic", "skills"), { recursive: true });
		pointSampleSkill("blue");
		mkdirSync(join(cwd, ".atomic", "prompts"), { recursive: true });
		writeFileSync(join(cwd, ".atomic", "prompts", "greet.md"), "---\ndescription: Greets\n---\n\nSay hello.\n");
		mkdirSync(join(cwd, ".atomic", "agents"), { recursive: true });
		writeFileSync(
			join(cwd, ".atomic", "agents", "finisher.md"),
			`---\nname: finisher\ndescription: Answers at once\nmodel: ${PROVIDER}/${CHILD_MODEL}\n---\n\nAnswer.\n`,
		);
		session = await supervisor();
	}, TIMEOUT_MS);

	afterAll(async () => {
		await session?.dispose();
		unregister?.();
		clearSubagentControls();
		if (cwd) removeTempDirectory(cwd);
	});

	test(
		"a child that finishes after its skill's directory moved resolves the skill where it now points, and an earlier child keeps its own",
		async () => {
			const blue = await sampleCandidateIdNow();
			const first = await launchAndFinish("first");
			assert.equal(sampleCandidateId(first), blue);

			pointSampleSkill("red");
			const red = await sampleCandidateIdNow();
			assert.notEqual(red, blue, "the skill's directory resolves somewhere else");
			const second = await launchAndFinish("second");

			assert.equal(sampleCandidateId(second), red);
			assert.equal(sampleCandidateId(first), blue);
		},
		TIMEOUT_MS,
	);

	test(
		"a change a caller makes to one finished child's prompt templates never reaches another's",
		async () => {
			const one = await launchAndFinish("one");
			const other = await launchAndFinish("other");
			const templates = async (taskId: string) => (await view?.taskCommands?.(taskId as never))?.promptTemplates;
			const path = (await templates(other))?.find((template) => template.name === "greet")?.sourceInfo?.path;
			assert.match(path ?? "", /greet\.md$/);

			const sourceInfo = (await templates(one))?.find((template) => template.name === "greet")?.sourceInfo;
			assert.ok(sourceInfo, "the finished child offers its prompt template");
			try {
				(sourceInfo as { path: string }).path = "/elsewhere/greet.md";
			} catch {
				// The child's commands may refuse the change; either way the other child's must not show it.
			}

			assert.equal((await templates(other))?.find((template) => template.name === "greet")?.sourceInfo?.path, path);
		},
		TIMEOUT_MS,
	);
});
