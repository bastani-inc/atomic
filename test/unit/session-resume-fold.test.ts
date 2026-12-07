import assert from "node:assert/strict";
import { test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.ts";
import {
	foldSessionResume,
	type SessionResumeIndex,
} from "../../packages/coding-agent/src/core/storage/session/session-resume.ts";

const timestamp = "2026-12-01T00:00:00.000Z";
const OWNER = "owner-session";

/** Builds a linear session, one entry after another. */
function session(prefix: string) {
	const entries: SessionEntry[] = [];
	let next = 0;
	const add = (entry: object): SessionEntry => {
		const linked = { ...entry, id: `${prefix}${next++}`, parentId: entries.at(-1)?.id ?? null, timestamp };
		entries.push(linked as SessionEntry);
		return linked as SessionEntry;
	};
	const custom = (customType: string, data: object) => add({ type: "custom", customType, data });
	const card = (customType: string, details: object, extra: object = {}) =>
		add({ type: "custom_message", customType, content: "card", display: true, details, ...extra });
	const make = {
		user: (text: string) =>
			add({ type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } }),
		assistant: (text: string, model = "m") =>
			add({
				type: "message",
				message: {
					role: "assistant",
					provider: "p",
					model,
					content: [{ type: "text", text }],
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1,
				},
			}),
		toolResult: (toolCallId: string) =>
			add({
				type: "message",
				message: { role: "toolResult", toolCallId, toolName: "bash", content: [], isError: false, timestamp: 1 },
			}),
		child: (childId: string, state: "running" | "terminal", extra: object = {}) =>
			custom("subagent-child", {
				version: 1,
				owner: { sessionId: OWNER },
				childId,
				runId: `run-${childId}`,
				agent: "worker",
				cwd: "/repo",
				index: 0,
				state,
				...extra,
			}),
		message: (id: string, extra: object = {}) => card("intercom_message", { message: { id, ...extra } }),
		inbox: (id: string, extra: object = {}) => custom("intercom_inbox", { message: { id, ...extra } }),
		received: (id: string) => custom("intercom_received", { messageId: id, message: { id } }),
		handled: (id: string) => custom("intercom_inbox_handled", { messageId: id }),
		ask: (askId: string) => custom("intercom_ask", { askId }),
		askSettled: (askId: string, askIds: string[] = []) =>
			custom("intercom_ask_settled", { askId, state: "answered", askIds }),
		askClosed: (messageId: string) => custom("intercom_ask_closed", { messageId }),
		sentReply: (replyTo: string) => custom("intercom_sent", { message: { replyTo } }),
		replyWait: (toolCallId: string) => custom("intercom_reply_wait", { toolCallId }),
		intent: (completionId: string, taskId = completionId) =>
			custom("task-completion-intent", { completionId, ownerId: OWNER, taskId }),
		ack: (completionId: string) => custom("task-completion-ack", { completionId }),
		notice: (completionId: string) => card("task-completion", {}, { stageAdmissionKey: completionId }),
		parked: (taskIds: string[]) =>
			custom("workflow-stage-parked-tasks", { tasks: taskIds.map((taskId) => ({ ownerId: OWNER, taskId })) }),
		protectedCard: () => card("note", {}, { protectedReconciliation: true }),
		reconciles: (id: string) => card("note", { protectedReconciliationOf: id }),
		runStart: (runId: string) => custom("workflow.run.start", { runId, name: "flow", ts: 1 }),
		runEnd: (runId: string) => custom("workflow.run.end", { runId }),
		identity: (sessionId: string) =>
			custom("intercom_session_identity", { sessionId, intercomSessionId: `intercom-${sessionId}` }),
		deliveryOp: (op: string) => custom("atomic-pooled-delivery-op", { op }),
		label: (targetId: string) => add({ type: "label", targetId, label: "l" }),
		model: (modelId: string) => add({ type: "model_change", provider: "p", modelId }),
		thinking: () => add({ type: "thinking_level_change", thinkingLevel: "high" }),
		subscription: () => custom("event_subscription", { id: "sub" }),
		extension: () => custom("my-extension-state", { value: 1 }),
		blueprint: () => card("blueprint-context", {}),
		slash: (requestId: string) => card("subagent-slash-result", { requestId }),
		name: (name: string) => add({ type: "session_info", name }),
	};
	return { entries, make };
}

/** Every protocol a resume index tracks, opened and settled in turn, with plain messages in between. */
function everyProtocol(make: ReturnType<typeof session>["make"]): void {
	make.user("hello");
	make.assistant("hi");
	make.model("m2");
	make.thinking();
	make.assistant("on m2", "m2");
	make.child("c1", "running");
	make.child("c2", "running");
	make.child("c1", "terminal", { taskId: "t1", terminalStatus: "completed" });
	make.child("c2", "terminal", { taskId: "t2", terminalStatus: "released" });
	make.child("c2", "running", { taskId: "t3" });
	make.inbox("m1");
	make.inbox("m2", { replyTo: "ask-out" });
	make.received("m1");
	make.message("m2", { expectsReply: true });
	make.message("m3", { replyTo: "ask-out-2" });
	make.inbox("m3");
	make.handled("m4");
	make.ask("a1");
	make.ask("a2");
	make.askSettled("a1", ["a2"]);
	make.askClosed("m2");
	make.sentReply("m2");
	make.replyWait("call-1");
	make.toolResult("call-1");
	make.replyWait("call-2");
	make.parked(["k1", "k2"]);
	make.intent("k1");
	make.notice("k1");
	make.ack("k1");
	make.intent("k2");
	make.intent("k3");
	make.ack("k3");
	make.intent("k3");
	make.protectedCard();
	make.reconciles("missing");
	make.runStart("r1");
	make.runStart("r2");
	make.runEnd("r1");
	make.identity(OWNER);
	make.identity(OWNER);
	make.deliveryOp("op1");
	make.deliveryOp("op1");
	make.label("x0");
	make.label("x0");
	make.subscription();
	make.extension();
	make.blueprint();
	make.slash("q1");
	make.name("named");
	make.user("bye");
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) deepFreeze(inner);
	}
	return value;
}

/** An index without its generation, which only a fold from scratch draws anew. */
function comparable(index: SessionResumeIndex): Omit<SessionResumeIndex, "epoch"> {
	const { epoch: _epoch, ...rest } = index;
	return rest;
}

test("a resume index folded one entry at a time equals the index of every entry, and each earlier index stays as it was", () => {
	const { entries, make } = session("e");
	everyProtocol(make);
	let index = foldSessionResume(undefined, []);
	for (let at = 0; at < entries.length; at++) {
		const previous = deepFreeze(index);
		const before = structuredClone(previous);
		// A frozen index throws on any change a fold would make to it.
		index = foldSessionResume(previous, [entries[at]!]);
		assert.deepEqual(previous, before, `folding entry ${at} left the earlier index as it was`);
		assert.deepEqual(
			comparable(index),
			comparable(foldSessionResume(undefined, entries.slice(0, at + 1))),
			`after entry ${at} (${entries[at]!.type})`,
		);
	}
	// The entries leave state in each part a resume reads, so the comparisons above cover every part.
	for (const part of [
		"latest",
		"fields",
		"childAliases",
		"workflowStarts",
		"delivered",
		"deliveryOps",
		"settled",
		"pending",
		"intents",
	] as const)
		assert.ok(Object.keys(index[part]).length > 0, `the folded ${part} is empty`);
});

test("folding one index again with other entries, as a retried write does, gives the index of those entries", () => {
	const { entries, make } = session("e");
	make.inbox("m1");
	make.ask("a1");
	make.intent("k1");
	make.inbox("m2");
	const previous = foldSessionResume(undefined, entries);
	const settles = session("s");
	settles.make.received("m1");
	settles.make.askSettled("a1");
	settles.make.ack("k1");
	settles.make.message("m2");
	const repeats = session("r");
	repeats.make.inbox("m1");
	repeats.make.ask("a1");
	repeats.make.intent("k1");
	repeats.make.inbox("m2");
	for (const [name, later] of [
		["settling them", settles.entries],
		["repeating them", repeats.entries],
		["settling them again", settles.entries],
	] as const) {
		const linked = later.map((entry, at) => ({ ...entry, parentId: at === 0 ? entries.at(-1)!.id : entry.parentId }));
		assert.deepEqual(
			comparable(foldSessionResume(previous, linked)),
			comparable(foldSessionResume(undefined, [...entries, ...linked])),
			name,
		);
	}
});

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

/** A main session that ran many subagents and took many messages: tens of thousands of settled keys in its index. */
function longSession() {
	const { entries, make } = session("l");
	for (let child = 0; child < 1_000; child++) {
		make.child(`c${child}`, "running");
		make.child(`c${child}`, "terminal", { taskId: `t${child}`, terminalStatus: "completed" });
	}
	for (let message = 0; message < 10_000; message++) make.message(`card-${message}`);
	for (let message = 0; message < 50_000; message++) make.received(`rcv-${message}`);
	for (let completion = 0; completion < 10_000; completion++) make.intent(`open-${completion}`);
	return foldSessionResume(undefined, entries);
}

type Make = ReturnType<typeof session>["make"];

/** Folds each kind of entry into a long session's index and a new one's, in turn, and returns the median times. */
function foldTimes(kinds: Record<string, (make: Make, round: number) => SessionEntry>) {
	const sessions = { long: { index: longSession(), took: new Map<string, number[]>() } };
	const targets = { ...sessions, new: { index: foldSessionResume(undefined, []), took: new Map<string, number[]>() } };
	for (let round = 0; round < 41; round++) {
		for (const [kind, make] of Object.entries(kinds)) {
			for (const target of Object.values(targets)) {
				const entry = make(session(`n${round}-`).make, round);
				const linked = { ...entry, parentId: target.index.lastId };
				const started = performance.now();
				target.index = foldSessionResume(target.index, [linked]);
				const took = performance.now() - started;
				target.took.set(kind, [...(target.took.get(kind) ?? []), took]);
			}
		}
	}
	return Object.keys(kinds).map((kind) => {
		const long = median(targets.long.took.get(kind)!);
		const short = median(targets.new.took.get(kind)!);
		console.log(`fold of ${kind}: ${long.toFixed(3)} ms long, ${short.toFixed(3)} ms new`);
		return { kind, long, short };
	});
}

test("folding a message into the resume index of a long session costs what it costs for a new session (#7133)", () => {
	for (const { kind, long, short } of foldTimes({
		"a user message": (make, round) => make.user(`u${round}`),
		"an assistant message": (make, round) => make.assistant(`a${round}`),
	})) {
		// The index's lists and records are the previous index's own when the entry leaves them as they were. Copying the
		// whole index made each of these folds take milliseconds here.
		assert.ok(
			long < short * 3 + 0.1,
			`folding ${kind} took ${long.toFixed(3)} ms on the long session and ${short.toFixed(3)} ms on a new one`,
		);
	}
});

test("folding an entry that adds to a long list of the resume index copies that list, not the whole index (#7133)", () => {
	for (const { kind, long } of foldTimes({
		"a tool result": (make, round) => make.toolResult(`call-${round}`),
		"a subagent message": (make, round) => make.message(`new-${round}`),
		"a task completion": (make, round) => make.intent(`new-${round}`),
	})) {
		// Each adds to one of the index's long lists (60,000 settled keys, 10,000 open task completions). Copying that list
		// costs a fraction of a millisecond; copying the whole index and building its lookups again took several.
		assert.ok(long < 1.5, `folding ${kind} took ${long.toFixed(3)} ms on the long session`);
	}
});
