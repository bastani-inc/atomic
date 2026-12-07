/**
 * #7111: a supervising session's engine kept growing while its subagents ran. A steady swarm (a dozen background
 * children at a time, each running background shells and reads, relaunched as they finish) runs under a supervising
 * session whose `subagent` tool rows are drawn as the interactive engine draws them: every frame hands each row its
 * latest result again and draws it. The heap the session keeps must not grow with the frames drawn or the children
 * that finished.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@bastani/atomic-ai/compat";
import type { TUI } from "@bastani/atomic-tui";
import { afterAll, beforeAll, test, vi } from "vitest";
import { InMemoryCodingAgentModelsStore } from "../../packages/coding-agent/src/core/models-store.js";
import {
	type AgentSession,
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	SettingsManager,
} from "../../packages/coding-agent/src/index.js";
import { ToolExecutionComponent } from "../../packages/coding-agent/src/modes/interactive/components/tool-execution.js";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

/** Structural cost: about 160 real child sessions with background shells, drawn every frame. */
const SWARM_TIMEOUT_MS = 600_000;
const PROVIDER = "faux-swarm-7111";
const MAIN_MODEL = "main-7111";
const CHILD_MODEL = "child-7111";
/** Children running at once. */
const LIVE = 12;
/** Tool calls each child makes before it answers: a background shell every second one, a read otherwise. */
const CHILD_TOOL_CALLS = 12;
const FEW_FINISHED = 40;
const MANY_FINISHED = 160;
/** How often the drawn rows are handed their results again and drawn, as frame requests do while children run. */
const FRAME_MS = 20;
/**
 * At most this many frames are drawn for each child that has finished, until every child has. Frames paced by the
 * clock alone took a larger share of the one thread the swarm also runs on the slower the machine was, so the swarm
 * took longer and more frames were drawn: on a busy CI runner it did not finish in time. With the limit, a slow machine
 * draws no more frames between two measurements than a fast one may.
 */
const FRAMES_PER_FINISHED_CHILD = 25;
/**
 * What the session may still hold between 40 and 160 finished children, over the 2,300 to 3,600 frames drawn between
 * them. A finished child keeps its record, its run's control and the session's own entries about it while its owner
 * still keeps them (the latest 256 finished tasks and runs): at most 10 MB here. When each drawn row kept every
 * component it drew before, the session grew 92 to 126 MB over the same frames.
 */
const RETAINED_GROWTH_BYTES = 24 * 1024 * 1024;
/** Frames drawn once every child has finished, with nothing left to change. */
const IDLE_FRAMES = 1_000;
/** What drawing them may add: nothing a frame draws is kept past the next one. Keeping them all added 37 to 61 MB. */
const IDLE_GROWTH_BYTES = 3 * 1024 * 1024;
/** Collections whose least heap in use is taken as the heap a measurement holds. */
const HEAP_SAMPLES = 3;

const finished = new Set<string>();

function taskNumber(text: string): string | undefined {
	return /TASK-(\d+)/.exec(text)?.[1];
}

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
	if (model.id === CHILD_MODEL) {
		const task = taskNumber(JSON.stringify(messages.find((message) => message.role === "user")?.content ?? ""));
		if (task === undefined) return fauxAssistantMessage("no task");
		const calls = messages.filter((message) => message.role === "toolResult").length;
		if (calls < CHILD_TOOL_CALLS)
			return fauxAssistantMessage(
				[
					calls % 2 === 0
						? fauxToolCall("bash", { command: `echo shell-${task}-${calls}`, wait: { kind: "background" } })
						: fauxToolCall("read", { path: "fixture.txt" }),
				],
				{ stopReason: "toolUse" },
			);
		finished.add(task);
		return fauxAssistantMessage(`done ${task}`);
	}
	const launch = /LAUNCH (\d+) FROM (\d+)/.exec(newestPrompt(messages, /LAUNCH \d+ FROM \d+/));
	if (!launch) return fauxAssistantMessage("ok");
	const [count, from] = [Number(launch[1]), Number(launch[2])];
	return fauxAssistantMessage(
		Array.from({ length: count }, (_, index) =>
			fauxToolCall("subagent", {
				agent: "swarm-7111",
				task: `Do TASK-${from + index}`,
				wait: { kind: "background" },
			}),
		),
		{ stopReason: "toolUse" },
	);
};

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

async function settledHeapBytes(): Promise<number> {
	const samples: number[] = [];
	for (let sample = 0; sample < HEAP_SAMPLES; sample++) {
		await new Promise((resolve) => setTimeout(resolve, 250));
		collectGarbage();
		collectGarbage();
		samples.push(process.memoryUsage().heapUsed);
	}
	return Math.min(...samples);
}

interface DrawnRow {
	readonly row: ToolExecutionComponent;
	result?: { content: never[]; details?: unknown; isError: boolean };
	partial: boolean;
}

let cwd: string;
let session: AgentSession;
let unregister: () => void;
let stopFrames: (() => void) | undefined;
let launched = 0;
let frames = 0;
/** How many frames may have been drawn so far. */
let frameLimit = (): number => FRAMES_PER_FINISHED_CHILD * (finished.size + 1);
const measured = new Map<number, { readonly heapBytes: number; readonly frames: number; readonly finished: number }>();

/** Draw the session's `subagent` rows as the interactive engine does: each frame hands each row its result again. */
function drawSubagentRows(): () => void {
	initTheme("dark");
	const rows = new Map<string, DrawnRow>();
	const ui = { requestRender() {} } as unknown as TUI;
	const unsubscribe = session.subscribe((event) => {
		if (!("toolName" in event) || event.toolName !== "subagent") return;
		if (event.type === "tool_execution_start") {
			const definition = session.getToolDefinition("subagent");
			const host = session.getAgentTaskHost();
			const getTaskRecord = (taskId: string) => host.taskRecords(new Set([taskId as never]))[0];
			const row = new ToolExecutionComponent(
				"subagent",
				event.toolCallId,
				event.args,
				{ getTaskRecord: getTaskRecord as never },
				definition,
				ui,
				cwd,
			);
			rows.set(event.toolCallId, { row, partial: true });
			return;
		}
		const drawn = rows.get(event.toolCallId);
		if (!drawn) return;
		if (event.type === "tool_execution_update") {
			drawn.result = { ...(event.partialResult as object), isError: false } as DrawnRow["result"];
			drawn.partial = true;
		} else if (event.type === "tool_execution_end") {
			drawn.result = { ...(event.result as object), isError: event.isError } as DrawnRow["result"];
			drawn.partial = false;
		}
	});
	const timer = setInterval(() => {
		if (frames >= frameLimit()) return;
		frames++;
		for (const drawn of rows.values()) {
			if (drawn.result) drawn.row.updateResult(drawn.result, drawn.partial);
			drawn.row.render(120);
		}
	}, FRAME_MS);
	return () => {
		clearInterval(timer);
		unsubscribe();
		rows.clear();
	};
}

async function runUntilFinished(count: number): Promise<void> {
	const deadline = Date.now() + SWARM_TIMEOUT_MS;
	while (finished.size < count) {
		const live = launched - finished.size;
		if (live < LIVE) {
			const launch = LIVE - live;
			const from = launched;
			launched += launch;
			await session.prompt(`LAUNCH ${launch} FROM ${from}`, { streamingBehavior: "followUp" });
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(Date.now() < deadline, `the swarm stalled at ${finished.size} finished children`);
	}
}

/**
 * Wait until every task the session's owner keeps has settled and been cleaned up, and the session is idle: the
 * children's results and their shells' notices have been handled, so nothing but frames runs afterward.
 */
async function settled(): Promise<void> {
	const host = session.getAgentTaskHost();
	await vi.waitFor(
		() => {
			const unsettled = host
				.taskRecords()
				.filter((task) => task.execution.kind !== "settled" || task.cleanup.kind !== "reaped");
			assert.deepEqual(
				unsettled.map((task) => task.ref.taskId),
				[],
			);
			assert.equal(session.isStreaming, false);
		},
		{ timeout: 120_000, interval: 50 },
	);
}

async function measure(): Promise<void> {
	// Let the children still running settle into the steady swarm the measurement compares.
	await new Promise((resolve) => setTimeout(resolve, 500));
	measured.set(measured.size, { heapBytes: await settledHeapBytes(), frames, finished: finished.size });
}

beforeAll(async () => {
	v8.setFlagsFromString("--no-flush-bytecode");
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("PI_CACHE_RETENTION", "none");
	cwd = makeTempDirectory("atomic-swarm-7111-");
	mkdirSync(join(cwd, ".atomic", "agents"), { recursive: true });
	writeFileSync(join(cwd, "fixture.txt"), "x".repeat(4096));
	writeFileSync(
		join(cwd, ".atomic", "agents", "swarm-7111.md"),
		`---\nname: swarm-7111\ndescription: Runs shells and reads\ntools: read, bash\nmodel: ${PROVIDER}/${CHILD_MODEL}\n---\n\nWork.\n`,
	);
	const faux = registerFauxProvider({ provider: PROVIDER, models: [{ id: MAIN_MODEL }, { id: CHILD_MODEL }] });
	unregister = () => faux.unregister();
	faux.setResponses(Array.from({ length: 50_000 }, () => respond));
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
	({ session } = await createAgentSession({
		cwd,
		modelRuntime,
		model: faux.getModel(MAIN_MODEL),
		settingsManager: SettingsManager.inMemory({
			// Loading the user's shell startup files would start two or three more shells for each child's first command.
			loadShellStartupFiles: false,
			compaction: { enabled: false },
			retry: { enabled: false },
			sessionSummary: { enabled: false },
		}),
		builtins: { mcp: false, "web-access": false },
	}));
	stopFrames = drawSubagentRows();
	await runUntilFinished(FEW_FINISHED);
	await measure();
	await runUntilFinished(MANY_FINISHED);
	await measure();
	await vi.waitFor(() => assert.equal(finished.size, launched), { timeout: 120_000, interval: 50 });
	await settled();
	frameLimit = () => Number.POSITIVE_INFINITY;
	await measure();
	const idleFrom = frames;
	await vi.waitFor(() => assert.ok(frames - idleFrom >= IDLE_FRAMES), { timeout: 120_000, interval: 50 });
	await measure();
}, SWARM_TIMEOUT_MS);

afterAll(async () => {
	stopFrames?.();
	await session?.dispose();
	unregister?.();
	clearSubagentControls();
	vi.unstubAllEnvs();
	if (cwd) removeTempDirectory(cwd);
});

test("a steady swarm's heap does not grow with the frames its subagent rows draw (#7111)", () => {
	const few = measured.get(0)!;
	const many = measured.get(1)!;
	const report = JSON.stringify({ few, many, growthMB: (many.heapBytes - few.heapBytes) / 1048576 });
	assert.ok(many.frames - few.frames >= 100, `the rows were drawn too few times to tell: ${report}`);
	assert.ok(many.heapBytes - few.heapBytes <= RETAINED_GROWTH_BYTES, `heap growth: ${report}`);
});

test("drawing the rows of finished subagents frame after frame keeps nothing more (#7111)", () => {
	const settled = measured.get(2)!;
	const drawn = measured.get(3)!;
	const report = JSON.stringify({ settled, drawn, growthMB: (drawn.heapBytes - settled.heapBytes) / 1048576 });
	assert.ok(drawn.frames - settled.frames >= IDLE_FRAMES, report);
	assert.ok(drawn.heapBytes - settled.heapBytes <= IDLE_GROWTH_BYTES, `heap growth while drawing: ${report}`);
});
