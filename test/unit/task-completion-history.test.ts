import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@bastani/atomic-ai/compat";
import { setKeybindings } from "@bastani/atomic-tui";
import { test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	readSessionHistory,
	readSessionHistoryChunks,
} from "../../packages/coding-agent/src/core/storage/session/history-pages.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import {
	TASK_COMPLETION_MESSAGE_TYPE,
	taskCompletionNotice,
} from "../../packages/coding-agent/src/core/tasks/completion.js";
import type {
	Cleanup,
	OperationId,
	OwnerId,
	Sequence,
	TaskId,
} from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { bindOwnerTaskStore, type OwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import {
	loadTaskOwnTranscriptHistory,
	type TaskTranscriptSource,
} from "../../packages/coding-agent/src/core/tasks/supervisor.js";
import { readTaskCompletionHistory } from "../../packages/coding-agent/src/core/tasks/task-completion-history.js";
import { withTaskTranscriptArchive } from "../../packages/coding-agent/src/core/tasks/task-view-source.js";
import { CustomMessageComponent } from "../../packages/coding-agent/src/modes/interactive/components/custom-message.js";
import {
	TaskCompletionMessage,
	type TaskCompletionMessageOptions,
} from "../../packages/coding-agent/src/modes/interactive/components/task-completion-message.js";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import { EngineRenderService } from "../../packages/coding-agent/src/modes/interactive-engine/engine-render-service.js";
import {
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../../packages/coding-agent/src/modes/interactive-engine/protocol.js";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.ts";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.ts";
import { agent } from "../helpers/released-task-launch.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import { stripVTControlCharacters } from "../helpers/visible-text.ts";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "toolUse") =>
	({
		role: "assistant",
		content,
		api: "test",
		provider: "test",
		model: "test",
		usage,
		stopReason,
		timestamp: 1,
	}) as AssistantMessage;
const result = (toolCallId: string, text: string): ToolResultMessage => ({
	role: "toolResult",
	toolCallId,
	toolName: "probe",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 1,
});
// Larger than a history page: read from the store or file a chunk at a time.
const oversized = (label: string) => `${label} ${"x".repeat(1_100_000)}`;

/** A settled child's own history after the history it inherited: calls, repeated and early results, oversized rows. */
async function appendOwnHistory(manager: SessionManager): Promise<void> {
	await manager.appendMessage({ role: "user", content: "Fix **#5220** spawn lock", timestamp: 2 });
	await manager.appendMessage(result("late-call", "late result, saved before its call"));
	await manager.appendMessage(
		assistant([
			{ type: "toolCall", id: "call-1", name: "lookup", arguments: { key: "lock" } },
			{ type: "toolCall", id: "late-call", name: "probe", arguments: { target: "late" } },
		]),
	);
	await manager.appendMessage(result("call-1", "superseded lookup"));
	await manager.appendMessage(result("call-1", "export const lock = 1;"));
	await manager.appendMessage(
		assistant([
			{ type: "text", text: oversized("unshown-answer") },
			{ type: "toolCall", id: "big-call", name: "probe", arguments: { target: "big" } },
		]),
	);
	await manager.appendMessage(result("big-call", `big result headline\n${oversized("big-tail")}`));
	await manager.appendMessage(result("unmatched", oversized("unshown-result")));
	await manager.appendMessage({ role: "user", content: oversized("unshown-follow-up"), timestamp: 3 });
	await manager.appendMessage(assistant([{ type: "text", text: "PR #5221 open" }], "stop"));
}

function notice(taskId: TaskId) {
	return taskCompletionNotice(
		{
			completionId: `completion-${taskId}`,
			ownerId: "owner" as OwnerId,
			taskId,
			terminalSequence: "1" as Sequence,
			result: {
				kind: "completed",
				output: {
					ownerId: "owner" as OwnerId,
					taskId,
					artifactId: `output:${taskId}`,
					byteCount: "13",
					omittedRanges: [],
				},
			},
			display: false,
		},
		{ kind: "agent", title: "#5220 spawn lock", agentName: "debugger", model: undefined, thinking: undefined },
		"PR #5221 open",
	);
}

/** The rows of an expanded card once its transcript is shown. */
async function expandedRows(taskId: TaskId, options: TaskCompletionMessageOptions): Promise<string[]> {
	let rendered = false;
	const card = new TaskCompletionMessage(notice(taskId), true, {
		...options,
		requestRender: () => {
			rendered = true;
		},
	});
	try {
		card.render(120);
		for (let i = 0; i < 400 && !rendered; i++) await new Promise((resolve) => setTimeout(resolve, 5));
		assert.ok(rendered, "the expanded card shows its transcript");
		return card.render(120);
	} finally {
		card.dispose();
	}
}

/**
 * A settled child's transcript, as its runner keeps it, bound to a task whose inherited history ends at `throughId`.
 * With `whole`, the binding reads its whole history with it and names no end of its run: a source whose history goes on
 * after its runner settled reads it through the session's end.
 */
async function boundTask(
	host: AgentTaskHost,
	settled: TaskTranscriptSource,
	throughId: string,
	whole?: () => Promise<ReturnType<TaskTranscriptSource["getEntries"]>>,
) {
	let loads = 0;
	// A wrapper binding, as a foreground launch binds the runner's source; it counts whole-history reads.
	const counted: TaskTranscriptSource = withTaskTranscriptArchive(
		{
			getSessionId: () => settled.getSessionId(),
			getEntries: () => settled.getEntries(),
			loadHistory: async () => {
				loads++;
				return whole ? { entries: await whole() } : settled.loadHistory!();
			},
			...(settled.readHistory ? { readHistory: settled.readHistory.bind(settled) } : {}),
			...(settled.readHistoryChunks ? { readHistoryChunks: settled.readHistoryChunks.bind(settled) } : {}),
			...(settled.getFallbackEntries ? { getFallbackEntries: settled.getFallbackEntries.bind(settled) } : {}),
		},
		settled,
	);
	const started = await host.startAgentTask(
		{ kind: "agent", agent: "debugger", task: "#5220 spawn lock", cwd: process.cwd() },
		`op-${throughId}` as OperationId,
		(context) => {
			context.bindTranscript({ getSessionId: () => "parent", getEntries: () => [{ id: throughId } as never] });
			context.bindTranscript(counted);
			return {
				result: Promise.resolve({
					kind: "completed" as const,
					output: {
						ownerId: context.ref.ownerId,
						taskId: context.ref.taskId,
						artifactId: `output:${context.ref.taskId}`,
						byteCount: "13",
						omittedRanges: [],
					},
				}),
				cleanup: Promise.resolve({ kind: "reaped" as const }),
			};
		},
	);
	assert.ok(started.ok);
	await host.waitForTask(started.value.taskId);
	const lease = host.resolveTask(started.value.taskId);
	assert.ok(lease.ok);
	return { taskId: started.value.taskId, lease: lease.value, loads: () => loads };
}

const backends = ["file", "memory", "sqlite"] as const;

test.each(backends)(
	"an expanded completion card reads a settled child's %s history a page at a time, with the rows of a whole read (#5593)",
	async (backend) => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		const root = makeTempDirectory("task-completion-history-");
		const database = backend === "sqlite" ? await openNodeSqliteDatabase(":memory:") : undefined;
		const shared = database
			? await SqlSessionStore.open(database)
			: backend === "memory"
				? new MemorySessionStore()
				: undefined;
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: `completion-history-${backend}` },
			authorizeLaunch() {},
		});
		try {
			const manager = shared && (await SessionManager.create(shared, root));
			let settled: TaskTranscriptSource | undefined;
			let cleanup: Promise<Cleanup> | undefined;
			const child = await runSingleInProcess(root, agent, "read the file", {
				cwd: root,
				sessionDir: root,
				runId: `completion-history-${backend}`,
				...(manager && { sessionManager: manager, resumeSession: true }),
				testSession: { output: "done" },
				taskExecution: {
					signal: new AbortController().signal,
					reportActivity() {},
					bindTranscript(source) {
						settled = source;
					},
					onExecution(run) {
						cleanup = run.cleanup;
					},
				},
			});
			await cleanup;
			assert.ok(settled?.loadHistory);
			const saved =
				shared && manager
					? await SessionManager.open(shared, manager.getSessionId())
					: await SessionManager.open(child.sessionFile!);
			const inheritedThrough = saved.getLeafId();
			assert.ok(inheritedThrough);
			try {
				await appendOwnHistory(saved);
			} finally {
				if (!shared) await saved.getSessionStore().close();
			}
			const task = await boundTask(host, settled, inheritedThrough, async () => {
				// The history appended after the runner settled is this task's own, read through the session's end.
				if (shared && manager) return [...(await shared.load(manager.getSessionId())).entries];
				const reopened = await SessionManager.open(child.sessionFile!);
				try {
					return [...(await reopened.getSessionStore().load(reopened.getSessionId())).entries];
				} finally {
					await reopened.getSessionStore().close();
				}
			});

			// What a whole read shows, as the card read it before.
			const whole = await expandedRows(task.taskId, {
				loadTranscript: () => loadTaskOwnTranscriptHistory(task.lease),
			});
			assert.equal(task.loads(), 1);
			let storeLoads = 0;
			if (shared) {
				const load = shared.load;
				Object.defineProperty(shared, "load", {
					configurable: true,
					get() {
						storeLoads++;
						return load;
					},
				});
			}
			const paged = await expandedRows(task.taskId, {
				loadTranscript: (_taskId, options) => readTaskCompletionHistory(task.lease, options?.signal),
			});
			assert.equal(task.loads(), 1, "the card never reads the whole history");
			assert.equal(storeLoads, 0, "the card never loads the whole session from its store");
			assert.deepEqual(paged, whole);

			const text = paged.map((row) => stripVTControlCharacters(row).trimEnd()).join("\n");
			assert.match(text, /⎿ {2}Prompt\n\s+Fix #5220 spawn lock\n/);
			assert.doesNotMatch(text, /read the file/, "the inherited history is not the task's own");
			assert.match(
				text,
				/lookup[\s\S]*export const lock = 1;[\s\S]*probe[\s\S]*late result, saved before its call[\s\S]*probe[\s\S]*big result headline/,
			);
			assert.doesNotMatch(text, /superseded lookup|unshown-/);
		} finally {
			await host.close("session-close");
			await shared?.close();
			await database?.close();
			clearSubagentControls();
			removeTempDirectory(root);
		}
	},
	120_000,
);

test("a completion card whose saved file is gone shows what the task kept and why, without a whole read (#5593)", async () => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	const root = makeTempDirectory("task-completion-history-gone-");
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: "completion-gone" }, authorizeLaunch() {} });
	try {
		let settled: TaskTranscriptSource | undefined;
		let cleanup: Promise<Cleanup> | undefined;
		const child = await runSingleInProcess(root, agent, "read the file", {
			cwd: root,
			sessionDir: root,
			runId: "completion-history-gone",
			testSession: { output: "done" },
			taskExecution: {
				signal: new AbortController().signal,
				reportActivity() {},
				bindTranscript(source) {
					settled = source;
				},
				onExecution(run) {
					cleanup = run.cleanup;
				},
			},
		});
		await cleanup;
		assert.ok(settled?.loadHistory && child.sessionFile);
		const header = JSON.parse(readFileSync(child.sessionFile, "utf8").split("\n")[0]!) as { id: string };
		const task = await boundTask(host, settled, header.id);
		rmSync(child.sessionFile);

		const whole = await expandedRows(task.taskId, {
			loadTranscript: () => loadTaskOwnTranscriptHistory(task.lease),
		});
		assert.equal(task.loads(), 1);
		const paged = await expandedRows(task.taskId, {
			loadTranscript: (_taskId, options) => readTaskCompletionHistory(task.lease, options?.signal),
		});
		assert.equal(task.loads(), 1, "a missing file is reported without a whole read");
		assert.deepEqual(paged, whole);
		const text = paged.map((row) => stripVTControlCharacters(row).trimEnd()).join("\n");
		assert.match(text, /Transcript unavailable · History unavailable: the session file was moved or deleted/);
		assert.match(text, /⎿ {2}Prompt\n\s+read the file/);
	} finally {
		await host.close("session-close");
		clearSubagentControls();
		removeTempDirectory(root);
	}
}, 120_000);

test.each(["in a page", "too large for a page"] as const)(
	"every field a completion card shows reads the same from a saved row %s as from a whole read (#5593)",
	async (size) => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		const store = new MemorySessionStore();
		const host = new AgentTaskHost({
			scope: { kind: "session", sessionId: `completion-fields-${size}` },
			authorizeLaunch() {},
		});
		try {
			const manager = await SessionManager.create(store, process.cwd());
			const inheritedThrough = await manager.appendMessage({
				role: "user",
				content: "inherited prompt",
				timestamp: 1,
			});
			// An unrelated field makes every row oversized, so each displayed field is selected from its chunks.
			const pad = size === "in a page" ? {} : { unshown: oversized("unshown-pad") };
			const messages: unknown[] = [
				{ role: "user", content: "", timestamp: 1 },
				{
					role: "user",
					content: [
						{ type: "image", data: "AAAA", mimeType: "image/png" },
						{ type: "text", text: "You are continuing from a fork\n\nTask:\nFix **the** lock" },
						{ type: "text", text: "now\n\n---\nUpdate progress at: /tmp/progress.md" },
					],
					timestamp: 1,
				},
				{ role: "user", content: "a later prompt", timestamp: 1 },
				result("early", "early output"),
				assistant([
					{ type: "thinking", thinking: "unshown-thinking" },
					{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/a.ts", offset: 3, limit: 10 } },
					{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "ls -la\npwd" } },
					{ type: "toolCall", id: "early", name: "probe", arguments: { target: "early" } },
					{ type: "toolCall", id: 7, name: "probe", arguments: [1, 2] } as never,
					{ type: "toolCall", name: "probe", arguments: null } as never,
					{
						type: "toolCall",
						id: "e1",
						name: "edit",
						arguments: { path: "src/b.ts", oldText: "a", newText: "b" },
					},
				]),
				result("r1", "first read"),
				{ ...result("r1", "line1\nline2\nline3"), durationMs: 2500 },
				{ ...result("b1", "total 0\nfile"), isError: true, durationMs: 1200 },
				{ ...result("e1", "Edited"), details: { diff: "-a\n+b" } },
				{ ...result("__proto__", "unmatched"), content: "not an array" },
			];
			for (const message of messages) await manager.appendMessage({ ...(message as object), ...pad } as never);
			const sessionId = manager.getSessionId();
			const entries = (await store.load(sessionId)).entries;
			const task = await boundTask(
				host,
				{
					getSessionId: () => sessionId,
					getEntries: () => [],
					loadHistory: async () => ({ entries: [...entries] }),
					readHistory: (options) => readSessionHistory(store, sessionId, options),
					readHistoryChunks: (reference, options) => readSessionHistoryChunks(store, reference, options),
				},
				inheritedThrough,
			);
			const whole = await expandedRows(task.taskId, {
				loadTranscript: () => loadTaskOwnTranscriptHistory(task.lease),
				cwd: "/repo",
			});
			const paged = await expandedRows(task.taskId, {
				loadTranscript: (_taskId, options) => readTaskCompletionHistory(task.lease, options?.signal),
				cwd: "/repo",
			});
			assert.equal(task.loads(), 1, "only the reference read the whole history");
			assert.deepEqual(paged, whole);
			const text = paged.map((row) => stripVTControlCharacters(row).trimEnd()).join("\n");
			assert.match(text, /⎿ {2}Prompt\n\s+Fix the lock\n\s+now\n/);
			assert.doesNotMatch(text, /inherited prompt|a later prompt|unshown-|first read/);
		} finally {
			await host.close("session-close");
			await store.close();
		}
	},
);

test("a call in a large saved row is found however the row escapes its characters (#5593)", async () => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	const root = makeTempDirectory("task-completion-escaped-");
	const host = new AgentTaskHost({
		scope: { kind: "session", sessionId: "completion-escaped" },
		authorizeLaunch() {},
	});
	try {
		const sessionId = "escaped-session";
		const path = join(root, "session.jsonl");
		const row = (id: string, message: unknown) =>
			JSON.stringify({ type: "message", id, parentId: null, timestamp: "1", message });
		const big = oversized("unshown-answer");
		const lines = [
			JSON.stringify({ type: "session", id: sessionId, version: 3, timestamp: "1", cwd: root }),
			row("inherited", { role: "user", content: "inherited prompt", timestamp: 1 }),
			row("prompt", { role: "user", content: "Fix the lock", timestamp: 1 }),
			// Written by a serializer that escapes letters: the row never spells the block's type.
			row(
				"escaped",
				assistant([
					{ type: "text", text: big },
					{ type: "toolCall", id: "c1", name: "probe", arguments: { target: "escaped" } },
				]),
			).replace('"type":"toolCall"', '"type":"tool\\u0043all"'),
			row("plain", assistant([{ type: "text", text: big }])),
			row("result", result("c1", "escaped output")),
		];
		assert.ok(!lines[3]!.includes("toolCall") && lines[3]!.length > 1_048_576);
		writeFileSync(path, `${lines.join("\n")}\n`);
		const entries = lines.slice(1).map((line) => JSON.parse(line));
		const task = await boundTask(
			host,
			withTaskTranscriptArchive(
				{ getSessionId: () => sessionId, getEntries: () => [], loadHistory: async () => ({ entries }) },
				async () => ({ ok: false, error: { message: "unused" } }),
				{ path, sessionId },
			),
			"inherited",
		);
		const whole = await expandedRows(task.taskId, { loadTranscript: () => loadTaskOwnTranscriptHistory(task.lease) });
		const paged = await expandedRows(task.taskId, {
			loadTranscript: (_taskId, options) => readTaskCompletionHistory(task.lease, options?.signal),
		});
		assert.equal(task.loads(), 1, "only the reference read the whole file");
		assert.deepEqual(paged, whole);
		assert.match(paged.map((r) => stripVTControlCharacters(r)).join("\n"), /probe\(escaped\)[\s\S]*escaped output/);
	} finally {
		await host.close("session-close");
		removeTempDirectory(root);
	}
});

test("folding or closing an expanded completion card stops the read only no other expanded card waits for (#5593)", async () => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	const signals: AbortSignal[] = [];
	const never = new Promise<undefined>(() => {});
	const options: TaskCompletionMessageOptions = {
		loadTranscript: (_taskId, read) => {
			signals.push(read!.signal!);
			return never;
		},
	};
	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
	const shown = notice("task-fold" as TaskId);

	const card = new TaskCompletionMessage(shown, false, options);
	card.render(100);
	await tick();
	assert.equal(signals.length, 0, "a folded card reads nothing");
	card.setExpanded(true);
	card.render(100);
	await tick();
	assert.equal(signals.length, 1);
	assert.equal(signals[0]!.aborted, false);
	card.setExpanded(false);
	assert.equal(signals[0]!.aborted, true, "folding stops the read");

	const first = new TaskCompletionMessage(shown, true, options);
	const second = new TaskCompletionMessage(shown, true, options);
	first.render(100);
	second.render(100);
	await tick();
	assert.equal(signals.length, 2, "cards showing the same notice share one read");
	first.setExpanded(false);
	assert.equal(signals[1]!.aborted, false, "the other expanded card still waits for it");
	second.dispose();
	assert.equal(signals[1]!.aborted, true, "closing the last card stops it");
});

test("an expanded completion card keeps the transcript it read when its row is drawn again from scratch (#5593)", async () => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	let reads = 0;
	let shown = false;
	const message = {
		role: "custom",
		customType: TASK_COMPLETION_MESSAGE_TYPE,
		content: "Subagent debugger completed",
		display: true,
		details: { notification: notice("task-redraw" as TaskId) },
		timestamp: 1,
	} as const;
	const row = new CustomMessageComponent(message, undefined, undefined, 1, true, [], undefined, undefined, {
		loadTranscript: async () => {
			reads++;
			return {
				kind: "task-completion-history",
				prompt: "Fix the lock",
				toolCalls: [
					{
						id: "c1",
						name: "probe",
						args: { target: "lock" },
						result: { content: [{ type: "text", text: "probe output" }], text: "probe output", isError: false },
					},
				],
			} as never;
		},
		requestRender: () => {
			shown = true;
		},
	});
	try {
		row.setExpanded(true);
		row.render(100);
		for (let i = 0; i < 400 && !shown; i++) await new Promise((resolve) => setTimeout(resolve, 5));
		const text = () => stripVTControlCharacters(row.render(100).join("\n"));
		assert.match(text(), /Prompt[\s\S]*Fix the lock[\s\S]*probe output/, "the expanded card shows its transcript");
		// A terminal that turns its images on, a theme change or a resize draws every row again from scratch.
		row.invalidate();
		assert.match(text(), /Prompt[\s\S]*Fix the lock[\s\S]*probe output/, "the card still shows its transcript");
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(reads, 1, "the card did not read its transcript again");
	} finally {
		row.dispose();
	}
});

test("a completion card the isolated engine draws shows its transcript again each time it is expanded (#5593)", async () => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	const host = new AgentTaskHost({ scope: { kind: "session", sessionId: "completion-engine" }, authorizeLaunch() {} });
	const service = new EngineRenderService((line) => {
		const message = parseInteractiveEngineMessage(line.trim());
		if (message?.type === "engine_custom_frame") frames.push(message.lines);
		if (message?.type === "engine_custom_invalidate") invalidations++;
	});
	const frames: (readonly string[])[] = [];
	let invalidations = 0;
	try {
		const entry = (id: string, message: unknown) => ({
			type: "message",
			id,
			parentId: null,
			timestamp: "1",
			message,
		});
		const entries = [
			entry("inherited", { role: "user", content: "inherited prompt", timestamp: 1 }),
			entry("prompt", { role: "user", content: "Fix the lock", timestamp: 1 }),
			entry("call", assistant([{ type: "toolCall", id: "c1", name: "probe", arguments: { target: "lock" } }])),
			entry("result", result("c1", "probe output")),
		] as never[];
		const task = await boundTask(
			host,
			{ getSessionId: () => "child", getEntries: () => [], loadHistory: async () => ({ entries }) },
			"inherited",
		);
		const session = {
			extensionRunner: { getMessageRenderer: () => undefined, resolveToolRenderers: () => undefined },
			getToolDefinition: () => undefined,
			sessionManager: { getCwd: () => "/" },
		};
		bindOwnerTaskStore(session, { resolveTask: (id: TaskId) => host.resolveTask(id) } as unknown as OwnerTaskStore);
		service.bindSession(session as never);
		const message = {
			role: "custom",
			customType: TASK_COMPLETION_MESSAGE_TYPE,
			content: "Subagent debugger completed",
			display: true,
			details: { notification: notice(task.taskId) },
			timestamp: 1,
		};
		const until = async (done: () => boolean, what: string) => {
			for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
			assert.ok(done(), what);
		};
		let requestId = 0;
		const render = async (expanded: boolean) => {
			const before = frames.length;
			service.handleLine(
				serializeInteractiveEngineFrame({
					type: "engine_message_render",
					componentId: "completion-card",
					requestId: ++requestId,
					width: 100,
					message,
					expanded,
					outputPad: 1,
				}).trim(),
			);
			await until(() => frames.length > before, "the engine draws the row");
			return frames
				.at(-1)!
				.map((row) => stripVTControlCharacters(row))
				.join("\n");
		};
		// The host repaints a row only when the engine says it changed; let each step's checks finish, as a reader does.
		const settle = () => new Promise((resolve) => setTimeout(resolve, 250));
		for (const expansion of ["first", "second"]) {
			const seen = invalidations;
			await render(true);
			await until(() => invalidations > seen, `the ${expansion} expansion asks the host to draw its transcript`);
			await settle();
			assert.match(await render(true), /Prompt[\s\S]*Fix the lock[\s\S]*probe output/, `${expansion} expansion`);
			await settle();
			assert.doesNotMatch(await render(false), /Tool calls/);
			await settle();
		}
	} finally {
		service.dispose();
		await host.close("session-close");
	}
});
