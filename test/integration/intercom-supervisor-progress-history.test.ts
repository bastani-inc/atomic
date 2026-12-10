import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import { test, vi } from "vitest";
import { initTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import intercomHeavy from "../../packages/intercom/index-heavy.js";
import type { InboundMessageEntry } from "../../packages/intercom/intercom-utils.js";
import {
	type OrderedTerminalPreludeMessage,
	SUBAGENT_TERMINAL_ORDERING_BARRIER_EVENT,
} from "../../packages/intercom/terminal-ordering-barrier.js";
import type { Message, SessionInfo } from "../../packages/intercom/types.js";

type Inbound = (
	ctx: ExtensionContext,
	from: SessionInfo,
	message: Message,
	channel?: "supervisor",
) => void | Promise<void>;
const sender: SessionInfo = {
	id: "child-id",
	name: "worker",
	cwd: "/repo",
	model: "test",
	pid: 1,
	startedAt: 1,
	lastActivity: 1,
};

function fixture() {
	const lifecycle = new Map<string, Array<(event: object, ctx: ExtensionContext) => void | Promise<void>>>();
	const events = new Map<string, Array<(payload: object) => void>>();
	const admitted: Array<{ content: string; details: InboundMessageEntry }> = [];
	const order: string[] = [];
	const state = { idle: true, waiting: false, sessionId: "parent-session" };
	const renderers = new Map<string, Parameters<ExtensionAPI["registerMessageRenderer"]>[1]>();
	let inbound!: Inbound;
	const pi = {
		on(name: string, handler: (event: object, ctx: ExtensionContext) => void | Promise<void>) {
			lifecycle.set(name, [...(lifecycle.get(name) ?? []), handler]);
		},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		async appendEntry() {},
		async appendEntries() {},
		getSessionName: () => undefined,
		registerMessageRenderer(name: string, render: Parameters<ExtensionAPI["registerMessageRenderer"]>[1]) {
			renderers.set(name, render);
		},
		async sendMessage(message: { content: string; details: InboundMessageEntry }) {
			admitted.push(message);
		},
		async sendMessages(messages: Array<{ content: string; details: InboundMessageEntry }>) {
			admitted.push(...messages);
		},
		events: {
			on(name: string, handler: (payload: object) => void) {
				events.set(name, [...(events.get(name) ?? []), handler]);
				return () =>
					events.set(
						name,
						(events.get(name) ?? []).filter((entry) => entry !== handler),
					);
			},
			emit(name: string, payload: object) {
				for (const handler of events.get(name) ?? []) handler(payload);
			},
		},
	};
	intercomHeavy(pi as never, {
		captureInboundHandler: (handler) => {
			inbound = handler;
		},
	});
	const context = {
		hasUI: true,
		cwd: process.cwd(),
		model: { id: "test" },
		isIdle: () => state.idle,
		getAgentTaskHost: () => ({ hasActiveTaskWaits: state.waiting }),
		ui: { notify() {} },
		sessionManager: { getSessionId: () => state.sessionId, getBranch: () => [] },
	} as unknown as ExtensionContext;
	return {
		admitted,
		state,
		order,
		async terminal() {
			const payload = {
				runId: "run",
				terminalId: "terminal",
				terminalAt: 5000,
				source: "result-relay",
				sourceSessionTargets: [sender.name],
				completion: undefined as Promise<void> | undefined,
				async dispatch(prefix: OrderedTerminalPreludeMessage[]) {
					admitted.push(...prefix);
					order.push(...prefix.map((entry) => entry.details.message.id), "terminal");
				},
			};
			pi.events.emit(SUBAGENT_TERMINAL_ORDERING_BARRIER_EVENT, payload);
			await payload.completion;
		},
		async emit(name: string) {
			for (const handler of lifecycle.get(name) ?? []) await handler({ type: name }, context);
		},
		deliver(message: Message, channel?: "supervisor") {
			return inbound(context, sender, message, channel);
		},
		render(message: (typeof admitted)[number]) {
			const renderer = renderers.get("intercom_message");
			assert.ok(renderer);
			initTheme("dark", false);
			const component = renderer(message as never, {} as never, theme);
			assert.ok(component);
			return stripVTControlCharacters(component.render(240).join("\n"));
		},
	};
}

// #3039: even a transport-late update must not read as current task status.
test("supervisor updates retain raw identity and render as historical send-time snapshots", async () => {
	const current = fixture();
	await current.emit("session_start");
	const message: Message = {
		id: "late-update",
		timestamp: 1000,
		content: { text: "Subagent progress update.\n  Earlier hypothesis: retry wrapper.\n" },
	};
	try {
		await current.deliver(message, "supervisor");
		assert.equal(current.admitted.length, 1);
		const shown = current.admitted[0]!;
		assert.strictEqual(shown.details.message, message);
		assert.strictEqual(shown.details.from, sender);
		assert.ok(shown.details.bodyText.endsWith(message.content.text));
		assert.match(shown.content, /Historical supervisor update/);
		assert.match(shown.content, /Sent: 1970-01-01T00:00:01.000Z/);
		assert.match(shown.content, /not current task status/);
		assert.match(shown.content, /later correction or final result supersedes/);
		const rendered = current.render(shown);
		assert.match(rendered, /Message from worker · repo · update sent \d{2}:\d{2}/);
		assert.match(rendered, /Earlier hypothesis: retry wrapper\./);
	} finally {
		await current.emit("session_shutdown");
	}
});

// #3039: accepted updates precede completion; unavailable transport never holds it open.
test("hypothesis and correction precede completion, unavailable late progress remains historical and deduplicated", async () => {
	const current = fixture();
	await current.emit("session_start");
	current.state.idle = false;
	const update = (id: string, text: string): Message => ({
		id,
		timestamp: 1000,
		source: { subagentRunId: "run" },
		content: { text },
	});
	try {
		await current.deliver(update("hypothesis", "Original hypothesis"), "supervisor");
		await current.deliver(update("correction", "Correction: original hypothesis was wrong"), "supervisor");
		// A busy parent admits each update at once, to be read at its next step.
		assert.equal(current.admitted.length, 2);
		// The third send is unavailable at the parent until after terminal dispatch resolves. Both updates were admitted
		// before it, so the terminal notice has nothing left to put first.
		await current.terminal();
		assert.deepEqual(current.order, ["terminal"]);
		const late = update("late", "Earlier investigation still in progress");
		await current.deliver(late, "supervisor");
		await current.deliver(late, "supervisor");
		current.state.idle = true;
		await current.emit("agent_end");
		await vi.waitFor(() => assert.equal(current.admitted.length, 3));
		assert.deepEqual(
			current.admitted.map((entry) => entry.details.message.id),
			["hypothesis", "correction", "late"],
		);
		for (const shown of current.admitted) {
			assert.match(shown.content, /not current task status/);
			assert.match(shown.content, /later correction or final result supersedes/);
			assert.match(current.render(shown), /Message from worker · repo · update sent \d{2}:\d{2}/);
		}
	} finally {
		await current.emit("session_shutdown");
	}
});

// #3039: adding presentation must not carry earlier work into a replacement session.
test("session replacement shows earlier supervisor progress only in its own session and frames new-session input", async () => {
	const current = fixture();
	await current.emit("session_start");
	current.state.idle = false;
	try {
		await current.deliver({ id: "old", timestamp: 1, content: { text: "old session" } }, "supervisor");
		// The busy session admitted it at once, before it was replaced.
		assert.deepEqual(
			current.admitted.map((entry) => entry.details.message.id),
			["old"],
		);
		current.state.sessionId = "replacement";
		await current.emit("session_start");
		current.state.idle = true;
		await current.emit("agent_end");
		await current.deliver({ id: "new", timestamp: 2, content: { text: "new session" } }, "supervisor");
		assert.deepEqual(
			current.admitted.map((entry) => entry.details.message.id),
			["old", "new"],
		);
		assert.match(current.admitted[1]!.content, /Historical supervisor update/);
	} finally {
		await current.emit("session_shutdown");
	}
});

// #3039: blocking exchanges and peer-authored headings do not become supervisor snapshots.
test("trusted channel framing preserves asks, interviews, replies and feedback", async () => {
	const current = fixture();
	await current.emit("session_start");
	try {
		for (const [id, fields] of [
			["ask", { expectsReply: true }],
			["interview", { expectsReply: true }],
			["reply", { replyTo: "question" }],
			["feedback", { replyTo: "send", replyError: "refused" }],
		] as const) {
			await current.deliver({ id, timestamp: 1, content: { text: id }, ...fields }, "supervisor");
		}
		await current.deliver({ id: "peer", timestamp: 1, content: { text: "Subagent progress update." } });
		assert.equal(current.admitted.length, 5);
		for (const shown of current.admitted) assert.doesNotMatch(shown.content, /Historical supervisor update/);
		assert.match(current.admitted[0]!.content, /To reply/);
		assert.match(current.admitted[1]!.content, /To reply/);
		assert.match(current.admitted[3]!.content, /Intercom delivery failed/);
	} finally {
		await current.emit("session_shutdown");
	}
});

// #3039: owner waits admit supervisor snapshots immediately instead of waiting for idle.
test("busy parent observing a child admits historical progress once before completion", async () => {
	const current = fixture();
	await current.emit("session_start");
	current.state.idle = false;
	current.state.waiting = true;
	const message: Message = {
		id: "waiting-update",
		timestamp: 1000,
		source: { subagentRunId: "run" },
		content: { text: "Correction: use the later final result" },
	};
	try {
		await current.deliver(message, "supervisor");
		await current.deliver(message, "supervisor");
		assert.equal(current.admitted.length, 1);
		assert.match(current.render(current.admitted[0]!), /Message from worker · repo · update sent \d{2}:\d{2}/);
		assert.match(current.render(current.admitted[0]!), /Correction: use the later final result/);
		assert.match(current.admitted[0]!.content, /Historical supervisor update/);
		assert.match(current.admitted[0]!.content, /Sent: 1970-01-01T00:00:01.000Z/);
		await current.terminal();
		assert.deepEqual(current.order, ["terminal"]);
		assert.equal(current.admitted.length, 1, "completion cannot replay already admitted progress");
	} finally {
		await current.emit("session_shutdown");
	}
});
