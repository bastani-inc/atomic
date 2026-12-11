import assert from "node:assert/strict";
import type { ToolDefinition, ToolRendererResolver } from "@bastani/atomic";
import { getKeybindings, setKeybindings, stripTerminalSequences } from "@bastani/atomic-tui";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import { initTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import intercom from "../../packages/intercom/index.js";
import {
	INTERCOM_SEND_OUTCOME_MESSAGE_TYPE,
	renderContactSupervisorCall,
	renderContactSupervisorResult,
	renderIntercomCall,
	renderIntercomResult,
	renderIntercomSendOutcomeMessage,
	sendOutcomeMessage,
} from "../../packages/intercom/result-renderers.js";
import { patternSendResult } from "../../packages/intercom/send-pattern-targets.js";

const originalKeybindings = getKeybindings();

beforeAll(() => {
	setKeybindings(new KeybindingsManager());
	initTheme("dark", false);
});

afterAll(() => {
	setKeybindings(originalKeybindings);
});

function contextOf(overrides: Partial<Parameters<typeof renderIntercomResult>[3]> = {}) {
	return {
		args: {},
		toolCallId: "test-call",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/workspace",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 1,
		keyText: () => "ctrl+o",
		keyHint: () => "ctrl+o to expand",
		...overrides,
	} as Parameters<typeof renderIntercomResult>[3];
}

function renderPlainIntercom(
	details: Record<string, unknown>,
	text: string,
	overrides: Partial<Parameters<typeof renderIntercomResult>[3]> = {},
	width = 120,
): string {
	const ctx = contextOf(overrides);
	const rendered = renderIntercomResult(
		{ content: [{ type: "text", text }], details },
		{ expanded: Boolean(ctx.expanded), isPartial: Boolean(ctx.isPartial) },
		theme,
		ctx,
	)
		.render(width)
		.join("\n");
	return stripTerminalSequences(rendered);
}

function renderPlainSupervisor(
	details: Record<string, unknown>,
	text: string,
	overrides: Partial<Parameters<typeof renderContactSupervisorResult>[3]> = {},
): string {
	const ctx = contextOf(overrides);
	const rendered = renderContactSupervisorResult(
		{ content: [{ type: "text", text }], details },
		{ expanded: Boolean(ctx.expanded), isPartial: Boolean(ctx.isPartial) },
		theme,
		ctx,
	)
		.render(120)
		.join("\n");
	return stripTerminalSequences(rendered);
}

describe("intercom and supervisor tool block rendering (#5350)", () => {
	test("previews sent messages beside their outcome and discloses the full message and delivery details", () => {
		const args = {
			action: "send",
			to: "worker-2",
			delivery: "followUp",
			message: "確認: Please rerun the migration after updating its fixture.\nKeep the production branch unchanged.",
		};
		const details = { delivered: true, messageId: "msg-2" };
		const text = "Message sent to worker-2";
		expect({
			collapsed: renderPlainIntercom(details, text, { args }, 66),
			expanded: renderPlainIntercom(details, text, { args, expanded: true }, 66),
		}).toMatchInlineSnapshot(`
			{
			  "collapsed": " ● Intercom(send → worker-2)
			   ⎿  Delivered · 確認: Please rerun the migra… (ctrl+o to expand)",
			  "expanded": " ● Intercom(send → worker-2)
			   ⎿  Delivered
			   ⎿  Message
			      確認: Please rerun the migration after updating its fixture.
			      Keep the production branch unchanged.
			   ⎿  Delivery mode: followUp
			   ⎿  Message id msg-2",
			}
		`);
	});

	test("previews a waiting ask with the actual expand key and shows the full question and ask id when expanded", () => {
		const args = { action: "ask", to: "worker-2", message: "Where is the fixture?\nWhich test should I run?" };
		const details = { delivered: true, pending: true, askId: "ask-2" };
		const text = "Ask ask-2 delivered to worker-2 (busy).";
		setKeybindings(new KeybindingsManager({ "app.tools.expand": ["ctrl+e"] }));
		try {
			expect({
				collapsed: renderPlainIntercom(details, text, { args }),
				expanded: renderPlainIntercom(details, text, { args, expanded: true }),
			}).toMatchInlineSnapshot(`
				{
				  "collapsed": " ● Intercom(ask → worker-2)
				   ⎿  Asked · reply will arrive as a message · Where is the fixture?… (ctrl+e to expand)",
				  "expanded": " ● Intercom(ask → worker-2)
				   ⎿  Asked · reply will arrive as a message
				   ⎿  Message
				      Where is the fixture?
				      Which test should I run?
				   ⎿  Ask id ask-2",
				}
			`);
		} finally {
			setKeybindings(new KeybindingsManager());
		}
	});

	test("leaves out the expand hint when the result is already shown in full", () => {
		const args = { action: "pending" };
		const raw = "No unresolved inbound or outbound asks.";
		const collapsed = renderPlainIntercom({}, raw, { args });
		assert.equal(collapsed, " ● Intercom(pending)\n   ⎿  No unresolved inbound or outbound asks.");
		assert.equal(renderPlainIntercom({}, raw, { args, expanded: true }), collapsed);
	});

	test("summarizes status and nonempty pending results before revealing their details", () => {
		const status = [
			"**Intercom Status:**",
			"Connected: Yes",
			"Session ID: session-1",
			"Groups: test",
			"Active visible sessions: 2",
			"Your asks awaiting a reply: 1",
		].join("\n");
		const statusArgs = { action: "status" };
		assert.match(
			renderPlainIntercom({}, status, { args: statusArgs }),
			/Connected · 2 visible sessions · 1 pending ask \(ctrl\+o to expand\)$/,
		);
		assert.match(renderPlainIntercom({}, status, { args: statusArgs, expanded: true }), /Session ID: session-1/);

		const pending = "**Pending asks:**\n- worker-2 · inbound-1 · 0s ago · Where is the fixture?";
		const pendingArgs = { action: "pending" };
		assert.match(renderPlainIntercom({}, pending, { args: pendingArgs }), /1 pending ask \(ctrl\+o to expand\)$/);
		assert.match(renderPlainIntercom({}, pending, { args: pendingArgs, expanded: true }), /Where is the fixture\?/);
	});

	test("renders queued sends as successful while preserving genuine delivery failures (#2784)", () => {
		const queued = renderPlainIntercom(
			{ delivered: false, queued: true, messageId: "msg-1" },
			"Message queued for workflow:stage",
			{ args: { action: "send", to: "workflow:stage", message: "hello" } },
		);
		assert.match(queued, /^ ● Intercom\(send → workflow:stage\)/m);
		assert.match(queued, /⎿ {2}Queued · hello/);
		assert.doesNotMatch(queued, /msg-1/);

		const queuedExpanded = renderPlainIntercom(
			{ delivered: false, queued: true, messageId: "msg-1" },
			"Message queued for workflow:stage",
			{ args: { action: "send", to: "workflow:stage", message: "hello **world**" }, expanded: true },
		);
		assert.match(queuedExpanded, /⎿ {2}Message\n {6}hello world/);
		assert.match(queuedExpanded, /⎿ {2}Message id msg-1/);

		const undelivered = renderPlainIntercom(
			{ delivered: false, reason: "no live session named wrker-2 (did you mean worker-2?)" },
			'Message to "wrker-2" was not delivered: no live session named wrker-2 (did you mean worker-2?)',
			{ args: { action: "send", to: "wrker-2", message: "hello" }, isError: true },
		);
		assert.match(undelivered, /^ ✗ Intercom\(send → wrker-2\) · refused/m);
		assert.match(undelivered, /⎿ {2}Refused · no live session named wrker-2 \(did you mean worker-2\?\)/);
	});

	test("renders Intercom send, pattern send, ask waiting/replied/backgrounded, reply, list, join, status and cancel (#5350)", () => {
		const delivered = renderPlainIntercom({ delivered: true, messageId: "msg-2" }, "Message sent to worker-2", {
			args: {
				action: "send",
				to: "worker-2",
				message: "hi",
				attachments: [
					{ type: "file", name: "a.ts", content: "1" },
					{ type: "file", name: "b.ts", content: "2" },
				],
			},
		});
		assert.match(delivered, /^ ● Intercom\(send → worker-2\) · 2 attachments/m);
		assert.match(delivered, /⎿ {2}Delivered · hi \(ctrl\+o to expand\)$/m);

		const patternSend = renderPlainIntercom(
			{
				target: "workflow:115ee8ba/**",
				delivered: 1,
				recipients: [
					{ target: "s1", label: "s1", outcome: "queued" },
					{ target: "s2", label: "s2", outcome: "queued" },
					{ target: "s3", label: "s3", outcome: "delivered" },
				],
			},
			"Message to `workflow:115ee8ba/**` reached 3 of 3 recipients",
			{ args: { action: "send", to: "workflow:115ee8ba/**", message: "sync" } },
		);
		assert.match(patternSend, /^ ● Intercom\(send → workflow:115ee8ba\/\*\*\) · 3 recipients/m);
		assert.match(patternSend, /⎿ {2}Queued for 2 · delivered to 1/);

		const askRunning = stripTerminalSequences(
			renderIntercomCall(
				{ action: "ask", to: "worker-2", message: "status?" },
				theme,
				contextOf({ isPartial: true, durationMs: 12_000 }) as never,
			)
				.render(120)
				.join("\n"),
		);
		assert.match(askRunning, /^ ∀ Intercom\(ask → worker-2\) · 12s/m);
		assert.match(askRunning, /⎿ {2}Waiting for reply · 12s/);

		const askReplied = renderPlainIntercom(
			{ askId: "ask-1", delivered: true, replied: true },
			"**Reply from worker-2:**\nFinished **migration** and `check`:\n- line 1\n- line 2\n- line 3\n- line 4",
			{ args: { action: "ask", to: "worker-2", message: "status?" }, durationMs: 41_000 },
		);
		assert.match(askReplied, /^ ● Intercom\(ask → worker-2\) · 41s/m);
		assert.match(askReplied, /⎿ {2}Reply from worker-2 · status\? \(ctrl\+o to expand\)/);
		const answered = renderPlainIntercom(
			{ askId: "ask-1", delivered: true, replied: true },
			"**Reply from worker-2:**\nFinished **migration** and `check`.",
			{ args: { action: "ask", to: "worker-2", message: "status?" }, expanded: true },
		);
		assert.match(answered, /⎿ {2}Reply from worker-2\n {6}Finished migration and check\./);
		assert.doesNotMatch(answered, /\*\*migration\*\*|to expand/);

		const askPending = renderPlainIntercom(
			{ askId: "ask-2", delivered: true, pending: true },
			'Ask ask-2 delivered to worker-2 (busy). The ask stays pending: cancel it with intercom({ action: "cancel", askId: "ask-2" }).',
			{ args: { action: "ask", to: "worker-2", message: "status?" } },
		);
		assert.match(askPending, /^ ● Intercom\(ask → worker-2\)/m);
		assert.match(askPending, /⎿ {2}Asked · reply will arrive as a message · status\? \(ctrl\+o to expand\)$/m);
		assert.doesNotMatch(askPending, /ask-2|cancel/);

		const replyDone = renderPlainIntercom({ delivered: true }, "Reply sent to worker-2", {
			args: { action: "reply", to: "worker-2", message: "ack" },
		});
		assert.match(replyDone, /^ ● Intercom\(reply → worker-2\)\n {3}⎿ {2}Delivered · ack$/m);

		const listText = [
			"**Current session** (groups: workflow:115ee8ba):",
			"- `self-id` [self, idle, group: workflow:115ee8ba] /repo (m) name: self",
			"",
			"**Other visible sessions and workflow stages:**",
			"- `peer-1` [thinking, group: workflow:115ee8ba] /repo (m) name: worker-2",
			"- `peer-2` [idle, group: workflow:115ee8ba] /repo (m) name: worker-3",
			"- `peer-3` [tool:bash, group: workflow:115ee8ba] /repo (m) name: worker-4",
		].join("\n");
		const listCollapsed = renderPlainIntercom(
			{ group: "workflow:115ee8ba", groups: ["workflow:115ee8ba"] },
			listText,
			{ args: { action: "list" } },
		);
		assert.match(
			listCollapsed,
			/^ ● Intercom\(list\)\n {3}⎿ {2}4 sessions in workflow:115ee8ba \(ctrl\+o to expand\)$/m,
		);
		const listExpanded = renderPlainIntercom({ group: "workflow:115ee8ba" }, listText, {
			args: { action: "list" },
			expanded: true,
		});
		assert.match(listExpanded, /worker-2 · busy\n {6}worker-3 · idle\n {6}worker-4 · busy/);

		const joinCall = stripTerminalSequences(
			renderIntercomCall({ action: "join", group: "team-a" }, theme, contextOf() as never)
				.render(120)
				.join("\n"),
		);
		assert.match(joinCall, /Intercom\(join → team-a\)/);

		const statusCall = stripTerminalSequences(
			renderIntercomCall({ action: "status" }, theme, contextOf() as never)
				.render(120)
				.join("\n"),
		);
		assert.match(statusCall, /Intercom\(status\)/);

		const cancelCall = stripTerminalSequences(
			renderIntercomCall({ action: "cancel", askId: "a1b2c3d4" }, theme, contextOf() as never)
				.render(120)
				.join("\n"),
		);
		assert.match(cancelCall, /Intercom\(cancel · a1b2c3d4\)/);
	});

	test("renders Supervisor need decision, progress update, reply markdown and structured reply parse warning (#5350)", () => {
		const waiting = stripTerminalSequences(
			renderContactSupervisorCall(
				{ reason: "need_decision", message: "Which schema?" },
				theme,
				contextOf({ isPartial: true, durationMs: 12_000 }) as never,
			)
				.render(120)
				.join("\n"),
		);
		assert.match(waiting, /^ ∀ Supervisor\(need decision\) · 12s\n {3}⎿ {2}Waiting for supervisor · 12s$/m);

		const progressDelivered = renderPlainSupervisor(
			{ delivered: true, messageId: "sup-1" },
			"Progress update sent to supervisor parent",
			{ args: { reason: "progress_update", message: "Halfway done" } },
		);
		assert.match(progressDelivered, /^ ● Supervisor\(progress update\)\n {3}⎿ {2}Delivered \(ctrl\+o to expand\)$/m);

		const replyWithParseIssue = renderPlainSupervisor(
			{ delivered: true, structuredReplyParseError: "missing responses array" },
			"**Reply from supervisor:**\nUse **Option A** with `strict: true`.",
			{ args: { reason: "interview_request", message: "Questions" } },
		);
		assert.match(replyWithParseIssue, /^ ● Supervisor\(interview\)/m);
		assert.match(replyWithParseIssue, /⎿ {2}Reply from supervisor\n {6}Use Option A with strict: true\./);
		assert.doesNotMatch(replyWithParseIssue, /\*\*Option A\*\*/);
		assert.match(replyWithParseIssue, /⎿ {2}! Structured reply could not be parsed · missing responses array/);
	});

	test("lightweight host registration exposes both intercom and contact_supervisor tool renderers for subagent transcripts (#5350)", () => {
		const tools = new Map<string, ToolDefinition>();
		let resolver: ToolRendererResolver | undefined;
		intercom({
			on() {},
			registerTool(tool: ToolDefinition) {
				tools.set(tool.name, tool);
			},
			registerToolRenderer(r: ToolRendererResolver) {
				resolver = r;
			},
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			events: { on: () => () => {}, emit() {} },
		} as never);
		assert.ok(resolver, "intercom must register a tool renderer resolver for host-viewed subagent transcripts");
		const supRenderers = resolver("contact_supervisor", () => tools.get("contact_supervisor"));
		assert.ok(supRenderers?.renderCall && supRenderers.renderResult);
		const callLines = stripTerminalSequences(
			supRenderers
				.renderCall({ reason: "progress_update", message: "hello" } as never, theme, contextOf() as never)
				.render(100)
				.join("\n"),
		);
		assert.match(callLines, /Supervisor\(progress update\)/);
	});

	test("only classifies anchored intercom refusal messages as refused", () => {
		for (const refusalText of [
			'Message to "worker-2" was not delivered: Session not found',
			'Reply to "worker-2" was not delivered: Session not found',
			"Cannot message the current session",
			'"worker-*" matches 2 sessions, and a name glob reaches more than one only with `broadcast: true`.',
			'ask needs one exact target, and "worker-*" is a pattern',
		]) {
			const rendered = renderPlainIntercom({}, refusalText, {
				args: { action: "send", to: "worker-2" },
				isError: true,
			});
			assert.match(rendered, /· refused/, refusalText);
		}

		const transportError = renderPlainIntercom({}, "Broker socket error while handling Cannot message retry", {
			args: { action: "send", to: "worker-2" },
			isError: true,
		});
		assert.match(transportError, /· failed/);
		assert.doesNotMatch(transportError, /· refused/);
	});
});

/** A send, ask or reply result as the intercom tool returns it, and the status word its block leads with. */
interface OutcomeCase {
	readonly args: Record<string, unknown>;
	readonly details: Record<string, unknown>;
	readonly text: string;
	readonly isError?: true;
	readonly word: string;
	readonly color: "success" | "warning" | "error" | "muted";
}

const SEND_ARGS = { action: "send", to: "worker-2", message: "rerun the fixture" };

const OUTCOMES: Readonly<Record<string, OutcomeCase>> = {
	delivered: {
		args: SEND_ARGS,
		details: { delivered: true, messageId: "m1" },
		text: "Message sent to worker-2",
		word: "Delivered",
		color: "success",
	},
	queued: {
		args: SEND_ARGS,
		details: { delivered: false, queued: true, messageId: "m2", target: "worker-2" },
		text: "Message queued for worker-2",
		word: "Queued",
		color: "success",
	},
	"queued for a finished subagent": {
		args: SEND_ARGS,
		details: { delivered: false, queued: true, resuming: true, messageId: "m3", target: "worker-2" },
		text: "Message queued for worker-2: it had finished, so the session that launched it is resuming it, and it gets this message as its next prompt. If the message cannot reach it you are told it was not delivered.",
		word: "Queued",
		color: "success",
	},
	refused: {
		args: SEND_ARGS,
		details: { delivered: false, messageId: "m4", reason: "Session not found" },
		text: 'Message to "worker-2" was not delivered: Session not found',
		isError: true,
		word: "Refused",
		color: "error",
	},
	unknown: {
		args: SEND_ARGS,
		details: {
			delivered: false,
			messageId: "m5",
			reason: "The recipient did not confirm the message in time.",
			outcome: "unknown",
		},
		text: 'Message to "worker-2": outcome unknown, it may still arrive. The recipient did not confirm the message in time. Check with the recipient before sending it again, because a new send is a new message.',
		isError: true,
		word: "Outcome unknown",
		color: "warning",
	},
	"in background": {
		args: SEND_ARGS,
		details: { delivered: false, pending: true },
		text: "A message for this session arrived, so the send to worker-2 goes on in the background. A message reports its outcome. Do not send it again.",
		word: "In background",
		color: "muted",
	},
	cancelled: {
		args: SEND_ARGS,
		details: {},
		text: "Message cancelled by user",
		word: "Cancelled",
		color: "muted",
	},
	ask: {
		args: { action: "ask", to: "worker-2", message: "rerun the fixture?" },
		details: { askId: "a1", delivered: true, pending: true },
		text: 'Ask a1 delivered to worker-2 (idle). The ask stays pending: its reply will arrive later as a message starting "Reply to your ask a1 from worker-2".',
		word: "Asked",
		color: "success",
	},
	reply: {
		args: { action: "reply", to: "worker-2", message: "rerun done" },
		details: { delivered: true, messageId: "m6", replyTo: "a0" },
		text: "Reply sent to worker-2",
		word: "Delivered",
		color: "success",
	},
};

function renderOutcome(outcome: OutcomeCase, expanded = false): string {
	const ctx = contextOf({ args: outcome.args, isError: outcome.isError === true, expanded });
	return renderIntercomResult(
		{ content: [{ type: "text", text: outcome.text }], details: outcome.details },
		{ expanded, isPartial: false },
		theme,
		ctx,
	)
		.render(200)
		.join("\n");
}

function renderOutcomeNotice(
	action: "send" | "ask",
	to: string,
	text: string,
	details: Record<string, unknown>,
): string {
	const notice = renderIntercomSendOutcomeMessage(
		{
			role: "custom",
			customType: INTERCOM_SEND_OUTCOME_MESSAGE_TYPE,
			content: `Outcome of the ${action} to ${to} that went on in the background: ${text}`,
			display: true,
			details: { action, to, ...details },
			timestamp: 0,
		} as never,
		{ expanded: false, outputPad: 1, keyText: () => "ctrl+o", keyHint: () => "ctrl+o to expand" } as never,
		theme,
	);
	assert.ok(notice, "the outcome message renders");
	return stripTerminalSequences(notice.render(200).join("\n"));
}

describe("send outcomes share the Intercom block", () => {
	test("every send outcome, an ask and a reply lead with a coloured status word under the same header (#8150)", () => {
		expect(
			Object.fromEntries(
				Object.entries(OUTCOMES).map(([name, outcome]) => [name, stripTerminalSequences(renderOutcome(outcome))]),
			),
		).toEqual({
			delivered: " ● Intercom(send → worker-2)\n   ⎿  Delivered · rerun the fixture (ctrl+o to expand)",
			queued: " ● Intercom(send → worker-2)\n   ⎿  Queued · rerun the fixture (ctrl+o to expand)",
			"queued for a finished subagent":
				" ● Intercom(send → worker-2)\n   ⎿  Queued · it had finished, so the session that launched it is resuming it, and it gets this message as its next prompt · rerun the fixture (ctrl+o to expand)",
			refused:
				" ✗ Intercom(send → worker-2) · refused\n   ⎿  Refused · Session not found · rerun the fixture (ctrl+o to expand)",
			unknown:
				" ! Intercom(send → worker-2) · outcome unknown\n   ⎿  Outcome unknown · The recipient did not confirm the message in time · rerun the fixture (ctrl+o to expand)",
			"in background":
				" ◌ Intercom(send → worker-2)\n   ⎿  In background · a message reports its outcome · rerun the fixture",
			cancelled: " ◼ Intercom(send → worker-2) · cancelled\n   ⎿  Cancelled · rerun the fixture",
			ask: " ● Intercom(ask → worker-2)\n   ⎿  Asked · reply will arrive as a message · rerun the fixture? (ctrl+o to expand)",
			reply: " ● Intercom(reply → worker-2)\n   ⎿  Delivered · rerun done (ctrl+o to expand)",
		});
		for (const [name, outcome] of Object.entries(OUTCOMES)) {
			assert.ok(
				renderOutcome(outcome).includes(theme.fg(outcome.color, outcome.word)),
				`${name}: "${outcome.word}" in ${outcome.color}`,
			);
		}
	});

	test("expanded, a status word keeps everything its collapsed line shortened (#8150)", () => {
		const finished = stripTerminalSequences(renderOutcome(OUTCOMES["queued for a finished subagent"]!, true));
		assert.match(
			finished,
			/⎿ {2}Queued · it had finished, [^\n]* If the message cannot reach it you are told it was not delivered\./,
		);
		assert.doesNotMatch(finished, /Queued for worker-2/);
		const unknown = stripTerminalSequences(renderOutcome(OUTCOMES.unknown!, true));
		assert.match(
			unknown,
			/⎿ {2}Outcome unknown · The recipient did not confirm the message in time\. Check with the recipient/,
		);
	});

	test("a send or ask that went on in the background reports its outcome in the block of the call, marked in background (#8150)", () => {
		const finished =
			"Message queued for worker-2: it had finished, so the session that launched it is resuming it, and it gets this message as its next prompt. If the message cannot reach it you are told it was not delivered.";
		expect({
			delivered: renderOutcomeNotice("send", "worker-2", "Message sent to worker-2", {
				messageId: "m1",
				delivered: true,
			}),
			queued: renderOutcomeNotice("send", "worker-2", finished, { messageId: "m2", delivered: false, queued: true }),
			refused: renderOutcomeNotice(
				"send",
				"worker-2",
				'Message to "worker-2" was not delivered: Session not found',
				{
					messageId: "m3",
					delivered: false,
					error: true,
				},
			),
			unknown: renderOutcomeNotice("send", "worker-2", OUTCOMES.unknown!.text, {
				messageId: "m4",
				delivered: false,
				outcome: "unknown",
				error: true,
			}),
			ask: renderOutcomeNotice("ask", "worker-2", OUTCOMES.ask!.text, { askId: "a1", delivered: true }),
		}).toEqual({
			delivered: " ● Intercom(send → worker-2) · in background\n   ⎿  Delivered (ctrl+o to expand)",
			queued:
				" ● Intercom(send → worker-2) · in background\n   ⎿  Queued · it had finished, so the session that launched it is resuming it, and it gets this message as its next prompt (ctrl+o to expand)",
			refused:
				" ✗ Intercom(send → worker-2) · refused · in background\n   ⎿  Refused · Session not found (ctrl+o to expand)",
			unknown:
				" ! Intercom(send → worker-2) · outcome unknown · in background\n   ⎿  Outcome unknown · The recipient did not confirm the message in time (ctrl+o to expand)",
			ask: " ● Intercom(ask → worker-2) · in background\n   ⎿  Asked · reply will arrive as a message (ctrl+o to expand)",
		});
	});

	test("a target with a colon in its name is never read as the reason a message waits (#8150)", () => {
		const target = "build: it is ready";
		const args = { action: "send", to: target, message: "rerun the fixture" };
		const queued = (text: string) =>
			stripTerminalSequences(
				renderOutcome({
					args,
					details: { delivered: false, queued: true, messageId: "m7" },
					text,
					word: "Queued",
					color: "success",
				}),
			);
		assert.equal(
			queued(`Message queued for ${target}`),
			" ● Intercom(send → build: it is ready)\n   ⎿  Queued · rerun the fixture (ctrl+o to expand)",
		);
		assert.equal(
			queued(
				`Message queued for ${target}: it is paused, so it is not resumed for this message; it gets it when the session that launched it continues it, after what it is continued with. If the message cannot reach it you are told it was not delivered.`,
			),
			" ● Intercom(send → build: it is ready)\n   ⎿  Queued · it is paused, so it is not resumed for this message; it gets it when the session that launched it continues it, after what it is continued with · rerun the fixture (ctrl+o to expand)",
		);
	});

	test("a pattern send that went on in the background shows exactly what the same send shows in the foreground (#8150)", () => {
		const result = patternSendResult("worker-*", [
			{ target: "s1", label: "worker-3", outcome: "delivered", messageId: "m8" },
			{
				target: "s2",
				label: "worker-4",
				outcome: "unknown",
				reason: "The recipient did not confirm the message in time.",
				messageId: "m9",
			},
		]);
		const args = { action: "send", to: "worker-*" };
		const keys = { keyText: () => "ctrl+o", keyHint: () => "ctrl+o to expand" };
		const shown = (expanded: boolean) => {
			const foreground = renderIntercomResult(
				{ content: result.content, details: result.details },
				{ expanded, isPartial: false },
				theme,
				contextOf({ args, expanded, isError: result.isError }),
			)
				.render(200)
				.map((line) => stripTerminalSequences(line));
			const notice = renderIntercomSendOutcomeMessage(
				sendOutcomeMessage("send", "worker-*", result) as never,
				{ expanded, outputPad: 1, ...keys } as never,
				theme,
			);
			assert.ok(notice);
			return { foreground, background: notice.render(200).map((line) => stripTerminalSequences(line)) };
		};
		for (const expanded of [false, true]) {
			const { foreground, background } = shown(expanded);
			const [head = "", ...rest] = foreground;
			assert.deepEqual(background, [`${head} · in background`, ...rest], expanded ? "expanded" : "collapsed");
		}
		assert.deepEqual(shown(false).foreground, [
			" ● Intercom(send → worker-*) · 2 recipients",
			"   ⎿  Delivered to 1 · unknown for 1 (ctrl+o to expand)",
		]);
		assert.deepEqual(shown(true).foreground, [
			" ● Intercom(send → worker-*) · 2 recipients",
			"   ⎿  Delivered to 1 · unknown for 1",
			"      worker-3 · delivered",
			"      worker-4 · unknown · The recipient did not confirm the message in time.",
		]);
	});

	test("the Intercom extension renders its outcome messages itself (#8150)", () => {
		const renderers = new Map<string, unknown>();
		intercom({
			on() {},
			registerTool() {},
			registerToolRenderer() {},
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer(customType: string, renderer: unknown) {
				renderers.set(customType, renderer);
			},
			events: { on: () => () => {}, emit() {} },
		} as never);
		assert.equal(renderers.get(INTERCOM_SEND_OUTCOME_MESSAGE_TYPE), renderIntercomSendOutcomeMessage);
	});
});
