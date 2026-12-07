import assert from "node:assert/strict";
import { getKeybindings, setKeybindings, stripTerminalSequences } from "@bastani/atomic-tui";
import { afterEach, beforeAll, describe, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { CustomMessage } from "../src/core/messages.js";
import {
	classifyBurstNotice,
	type NoticeGroupRole,
	NoticeGroupTracker,
	renderNoticeGroupMemberRow,
	renderNoticeGroupSummaryRow,
} from "../src/modes/interactive/components/notice-group-tracker.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const originalKeybindings = getKeybindings();

beforeAll(() => initTheme("dark", false));
afterEach(() => setKeybindings(originalKeybindings));

function wakeMessage(childName = "subagent-scout-12345678-1", fromName = "subagent-scout-12345678-2"): CustomMessage {
	return {
		role: "custom",
		customType: "intercom_subagent_wake",
		content: `Resuming subagent \`${childName}\` (12345678:0) for an Intercom message from ${fromName}.`,
		display: true,
		details: {
			childName,
			childId: "12345678:0",
			from: { id: "from-id", name: fromName },
		},
		timestamp: 1000,
	};
}

function attemptMessage(
	attempts: Array<{ childId: string; agent: string; taskId: string; previousTaskId?: string; reason: string }>,
): CustomMessage {
	return {
		role: "custom",
		customType: "subagent-attempt",
		content: `${attempts.length} subagent attempt notice`,
		display: true,
		details: { attempts },
		timestamp: 1001,
	};
}

function completionMessage(overrides: {
	status?: "completed" | "failed" | "cancelled";
	lineStatus?: "success" | "failure" | "stopped" | "warning" | "paused" | "waiting";
	taskKind?: "agent" | "command";
	agentName?: string;
	title?: string;
	preview?: string;
	exitCode?: number;
	resultKind?: "completed" | "failed" | "cancelled";
	omitNotification?: boolean;
}): CustomMessage {
	if (overrides.omitNotification) {
		return {
			role: "custom",
			customType: "task-completion",
			content: overrides.title ?? "Background task completed",
			display: true,
			details: {},
			timestamp: 1002,
		};
	}
	const status = overrides.status ?? "completed";
	const taskKind = overrides.taskKind ?? "agent";
	return {
		role: "custom",
		customType: "task-completion",
		content: overrides.title ?? "Subagent worker completed",
		display: true,
		details: {
			notification: {
				title: overrides.title ?? "Subagent worker completed: task",
				preview: overrides.preview ?? "build-runner merged #1803",
				status,
				taskId: "task-1-0-1",
				taskKind,
				...(overrides.agentName
					? { agentName: overrides.agentName }
					: taskKind === "agent"
						? { agentName: "worker" }
						: {}),
				...(overrides.lineStatus
					? {
							line: {
								status: overrides.lineStatus,
								label: taskKind === "agent" ? "Agent" : "Background command",
								outcome: overrides.lineStatus === "success" ? "finished" : "failed",
							},
						}
					: {}),
			},
			...(overrides.resultKind !== undefined || overrides.exitCode !== undefined
				? {
						result: {
							kind: overrides.resultKind ?? (status === "failed" ? "failed" : "completed"),
							...(overrides.exitCode !== undefined ? { exitCode: overrides.exitCode } : {}),
						},
					}
				: {}),
		},
		timestamp: 1002,
	};
}

function heartbeatMessage(options: { count?: number; attention?: string; malformed?: boolean } = {}): CustomMessage {
	if (options.malformed) {
		return {
			role: "custom",
			customType: "task-heartbeat",
			content: "♥ Task heartbeat",
			display: true,
			details: { invalid: true },
			timestamp: 1003,
		};
	}
	const count = options.count ?? 2;
	return {
		role: "custom",
		customType: "task-heartbeat",
		content: `♥ Task heartbeat (${count} tasks)`,
		display: true,
		details: {
			scheduledAt: 1003,
			tasks: Array.from({ length: count }, (_, i) => ({
				taskId: `task-1-0-${i + 1}`,
				kind: "agent",
				title: `worker ${i + 1}`,
				elapsedMs: 900_000,
				intervalMs: 900_000,
				...(i === 0 && options.attention !== undefined ? { attention: options.attention } : {}),
			})),
			more: [],
			moreCount: 0,
		},
		timestamp: 1003,
	};
}

function intercomMessage(
	options: {
		fromName?: string;
		text?: string;
		expectsReply?: boolean;
		replyError?: string;
		replyTo?: string;
		replyCommand?: string;
		delivery?: "steer" | "followUp" | "interrupt";
		channel?: "supervisor";
		malformed?: boolean;
	} = {},
): CustomMessage {
	if (options.malformed) {
		return {
			role: "custom",
			customType: "intercom_message",
			content: options.text ?? "Malformed inbound message",
			display: true,
			details: { from: { id: "s1", name: "peer" } },
			timestamp: 1004,
		};
	}
	return {
		role: "custom",
		customType: "intercom_message",
		content: options.text ?? "Merged #1803",
		display: true,
		details: {
			from: { id: "s1", name: options.fromName ?? "build-runner", cwd: "/work" },
			message: {
				id: "m1",
				timestamp: 1004,
				...(options.expectsReply !== undefined ? { expectsReply: options.expectsReply } : {}),
				...(options.replyError !== undefined ? { replyError: options.replyError } : {}),
				...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
				...(options.delivery !== undefined ? { delivery: options.delivery } : {}),
				content: { text: options.text ?? "Merged #1803" },
			},
			...(options.replyCommand !== undefined ? { replyCommand: options.replyCommand } : {}),
			...(options.channel !== undefined ? { channel: options.channel } : {}),
		},
		timestamp: 1004,
	};
}

describe("classifyBurstNotice", () => {
	test("classifies routine high-burst notice types into their categories", () => {
		const wake = classifyBurstNotice(wakeMessage());
		assert.equal(wake.kind, "groupable");
		assert.equal(wake.summary.category, "resumed");

		const attempt = classifyBurstNotice(
			attemptMessage([{ childId: "c1:0", agent: "worker", taskId: "task-1-0-9", reason: "intercom-message" }]),
		);
		assert.equal(attempt.kind, "groupable");
		assert.equal(attempt.summary.category, "resumed");

		const done = classifyBurstNotice(completionMessage({ status: "completed", lineStatus: "success" }));
		assert.equal(done.kind, "groupable");
		assert.equal(done.summary.category, "finished");

		const hb = classifyBurstNotice(heartbeatMessage({ count: 3 }));
		assert.equal(hb.kind, "groupable");
		assert.equal(hb.summary.category, "heartbeats");

		const msg = classifyBurstNotice(intercomMessage({ fromName: "build-runner", text: "Merged #1803" }));
		assert.equal(msg.kind, "groupable");
		assert.equal(msg.summary.category, "messages");
	});

	test("never folds failed, cancelled, warning, non-zero exit, or malformed task completions", () => {
		assert.equal(classifyBurstNotice(completionMessage({ status: "failed" })).kind, "attention");
		assert.equal(classifyBurstNotice(completionMessage({ status: "cancelled" })).kind, "attention");
		assert.equal(
			classifyBurstNotice(completionMessage({ status: "completed", lineStatus: "failure" })).kind,
			"attention",
		);
		assert.equal(
			classifyBurstNotice(completionMessage({ status: "completed", lineStatus: "warning" })).kind,
			"attention",
		);
		assert.equal(
			classifyBurstNotice(
				completionMessage({ status: "completed", taskKind: "command", resultKind: "completed", exitCode: 1 }),
			).kind,
			"attention",
		);
		assert.equal(
			classifyBurstNotice(completionMessage({ status: "completed", taskKind: "command", resultKind: "completed" }))
				.kind,
			"attention",
		);
		assert.equal(classifyBurstNotice(completionMessage({ omitNotification: true })).kind, "attention");
	});

	test("never folds intercom asks, delivery errors, interrupts, attention heartbeats, or control notices", () => {
		assert.equal(
			classifyBurstNotice(intercomMessage({ expectsReply: true, text: "status: completed" })).kind,
			"attention",
		);
		assert.equal(
			classifyBurstNotice(intercomMessage({ replyTo: "ask-1", replyError: "recipient gone" })).kind,
			"attention",
		);
		assert.equal(classifyBurstNotice(intercomMessage({ replyCommand: "intercom reply" })).kind, "attention");
		assert.equal(classifyBurstNotice(intercomMessage({ delivery: "interrupt" })).kind, "attention");
		assert.equal(classifyBurstNotice(intercomMessage({ malformed: true })).kind, "attention");

		assert.equal(classifyBurstNotice(heartbeatMessage({ attention: "needs_attention: stalled" })).kind, "attention");
		assert.equal(classifyBurstNotice(heartbeatMessage({ malformed: true })).kind, "attention");

		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "subagent_control_notice",
				content: "Subagent needs attention",
				display: true,
				details: { event: { type: "needs_attention" } },
				timestamp: 1005,
			}).kind,
			"attention",
		);
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "extension-custom-card",
				content: "Hello",
				display: true,
				timestamp: 1006,
			}).kind,
			"other",
		);
	});

	test("sanitizes ANSI escapes, 8-bit C1, OSC 8/52, unterminated OSC, CR, Unicode line separators, and full Bidi_Control set in headlines", () => {
		const malicious = intercomMessage({
			fromName: "\x1b[31mpeer\x1b]52;c;ZGF0YQ==\x07\x9b31m\u061c\u200e\u200f",
			text: "\x1b]8;;https://evil.test\x07click\x1b]8;;\x07\x1b[2J\x1b[Hfake\rspoof\u2028next\u2029para\u202eevil\u2066iso\u2069\x1b]52;c;unterminated",
		});
		const result = classifyBurstNotice(malicious);
		assert.equal(result.kind, "groupable");
		assert.ok(!result.summary.headline.includes("\x1b"));
		assert.ok(!result.summary.headline.includes("\x9b"));
		assert.ok(!result.summary.headline.includes("\n"));
		assert.ok(!result.summary.headline.includes("\r"));
		assert.ok(!/\p{Bidi_Control}/u.test(result.summary.headline));
		assert.ok(!/\p{Bidi_Control}/u.test(result.summary.compactLabel));
		assert.ok(!/\p{Bidi_Control}/u.test(result.summary.compactDetail ?? ""));
		assert.ok(!result.summary.headline.includes("\u2028"));
		assert.ok(!result.summary.headline.includes("\u2029"));
		assert.ok(!result.summary.headline.includes("ZGF0YQ"));
		assert.ok(!result.summary.headline.includes("https://evil.test"));
		assert.ok(result.summary.headline.includes("<U+061C>"));
		assert.ok(result.summary.headline.includes("<U+200E>"));
		assert.ok(result.summary.headline.includes("<U+200F>"));
		assert.ok(result.summary.headline.includes("<U+202E>"));
	});

	test("fails closed without invoking getters or proxy traps on nested attention fields and malformed command exits", () => {
		let getterInvoked = false;
		const trapGetter = (value: unknown) => ({
			enumerable: true,
			get() {
				getterInvoked = true;
				return value;
			},
		});

		// Top-level notification getter
		const detailsWithGetter = Object.defineProperty({}, "notification", trapGetter({ status: "completed" }));
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "task-completion",
				content: "x",
				display: true,
				details: detailsWithGetter,
				timestamp: 1010,
			}).kind,
			"attention",
		);

		// Nested accessor-backed Intercom attention fields on an otherwise plain message
		for (const field of ["expectsReply", "replyError", "delivery"] as const) {
			const msg: Record<string, unknown> = { id: "m1", timestamp: 1, content: { text: "hi" } };
			Object.defineProperty(msg, field, trapGetter(field === "delivery" ? "interrupt" : true));
			assert.equal(
				classifyBurstNotice({
					role: "custom",
					customType: "intercom_message",
					content: "hi",
					display: true,
					details: { from: { id: "s1", name: "peer" }, message: msg },
					timestamp: 1010,
				}).kind,
				"attention",
				`accessor-backed intercom ${field} must stay standalone`,
			);
		}
		const detailsReplyCmd: Record<string, unknown> = {
			from: { id: "s1", name: "peer" },
			message: { id: "m1", timestamp: 1, content: { text: "hi" } },
		};
		Object.defineProperty(detailsReplyCmd, "replyCommand", trapGetter("intercom reply"));
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "intercom_message",
				content: "hi",
				display: true,
				details: detailsReplyCmd,
				timestamp: 1010,
			}).kind,
			"attention",
		);

		// Nested completion notification/line/result accessors and malformed command exit values
		const notifStatusGetter: Record<string, unknown> = { title: "t", preview: "ok", taskId: "t1" };
		Object.defineProperty(notifStatusGetter, "status", trapGetter("failed"));
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "task-completion",
				content: "t",
				display: true,
				details: { notification: notifStatusGetter },
				timestamp: 1010,
			}).kind,
			"attention",
		);

		for (const badExit of ["1", "0", Number.NaN, null, {}]) {
			assert.equal(
				classifyBurstNotice({
					role: "custom",
					customType: "task-completion",
					content: "cmd",
					display: true,
					details: {
						notification: {
							title: "cmd",
							preview: "out",
							status: "completed",
							taskId: "t1",
							taskKind: "command",
							line: { status: "success", label: "Background command", outcome: "completed" },
						},
						result: { kind: "completed", exitCode: badExit },
					},
					timestamp: 1010,
				}).kind,
				"attention",
				`malformed command exitCode ${String(badExit)} must stay standalone`,
			);
		}

		// Nested heartbeat task attention getter and proxied tasks array
		const hbTask: Record<string, unknown> = {
			taskId: "t1",
			kind: "agent",
			title: "worker",
			elapsedMs: 1000,
			intervalMs: 60_000,
		};
		Object.defineProperty(hbTask, "attention", trapGetter("stalled"));
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "task-heartbeat",
				content: "hb",
				display: true,
				details: { scheduledAt: 1, tasks: [hbTask], more: [], moreCount: 0 },
				timestamp: 1010,
			}).kind,
			"attention",
		);

		const proxiedTasks = new Proxy([], {
			get() {
				getterInvoked = true;
				return [];
			},
		});
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "task-heartbeat",
				content: "hb",
				display: true,
				details: { scheduledAt: 1, tasks: proxiedTasks, more: [], moreCount: 0 },
				timestamp: 1010,
			}).kind,
			"attention",
		);

		const proxied = new Proxy(
			{ from: { id: "s1", name: "peer" }, message: { id: "m1", timestamp: 1, content: { text: "hi" } } },
			{
				get() {
					getterInvoked = true;
					return undefined;
				},
			},
		);
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "intercom_message",
				content: "hi",
				display: true,
				details: proxied,
				timestamp: 1011,
			}).kind,
			"attention",
		);

		assert.equal(getterInvoked, false, "classifier must never invoke untrusted getters or proxy traps");

		const revokedTasks = Proxy.revocable([], {});
		revokedTasks.revoke();
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "task-heartbeat",
				content: "hb",
				display: true,
				details: { scheduledAt: 1, tasks: revokedTasks.proxy, more: [], moreCount: 0 },
				timestamp: 1011,
			}).kind,
			"attention",
			"revoked proxy tasks array must fail closed without throwing",
		);

		const revokedAttempts = Proxy.revocable([], {});
		revokedAttempts.revoke();
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "subagent-attempt",
				content: "attempt",
				display: true,
				details: { attempts: revokedAttempts.proxy },
				timestamp: 1011,
			}).kind,
			"attention",
			"revoked proxy attempts array must fail closed without throwing",
		);

		const revokedContent = Proxy.revocable([], {});
		revokedContent.revoke();
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "intercom_subagent_wake",
				content: revokedContent.proxy as unknown as string,
				display: true,
				details: { childName: "subagent-scout-12345678-1", from: { id: "s1", name: "peer" } },
				timestamp: 1011,
			}).kind,
			"groupable",
			"revoked proxy content array must not throw during wake text extraction",
		);

		// Deeply nested throwing getter on content.text and throwing display property must fail closed standalone
		const throwingBody: Record<string, unknown> = {};
		Object.defineProperty(throwingBody, "text", {
			enumerable: true,
			get() {
				throw new Error("nested getter explosion");
			},
		});
		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "intercom_message",
				content: "fallback",
				display: true,
				details: {
					from: { id: "s1", name: "peer" },
					message: { id: "m1", timestamp: 1, content: throwingBody },
				},
				timestamp: 1011,
			}).kind,
			"attention",
			"nested throwing getter must fail closed to attention without throwing",
		);

		const tracker = new NoticeGroupTracker();
		let roleAfterThrow: NoticeGroupRole | undefined;
		const throwingDisplay = Object.defineProperty(
			{ role: "custom", customType: "intercom_message", content: "hi", timestamp: 1 },
			"display",
			{
				enumerable: true,
				get() {
					throw new Error("display getter explosion");
				},
			},
		) as unknown as CustomMessage;
		assert.equal(
			tracker.append(throwingDisplay, (role) => {
				roleAfterThrow = role;
			}).kind,
			"attention",
		);
		assert.equal(roleAfterThrow?.kind, "standalone");

		assert.equal(
			classifyBurstNotice(intercomMessage({ replyTo: "ask-1", replyError: "" })).kind,
			"attention",
			"empty-string replyError must still fail closed as delivery error",
		);

		assert.equal(
			classifyBurstNotice({
				role: "custom",
				customType: "task-completion",
				content: "3 tasks completed while away",
				display: true,
				details: {
					completionIds: ["c1", "c2"],
					omittedCount: 1,
					notification: {
						title: "3 tasks completed",
						preview: "summary",
						status: "completed",
						taskId: "t1",
						taskKind: "agent",
						line: { status: "success", label: "Agent", outcome: "finished" },
					},
				},
				timestamp: 1012,
			}).kind,
			"attention",
			"resumed batch completion summaries must stay visible standalone",
		);
	});

	test("prefers meaningful preview line over boilerplate resumed prompt in agent completion headline", () => {
		const done = classifyBurstNotice(
			completionMessage({
				title: "Subagent scout completed: You were resumed because subagent-scout-a sent you an Intercom message",
				preview: "Merged repo#1803 cleanly.\nChanged files: none.",
			}),
		);
		assert.equal(done.kind, "groupable");
		assert.match(done.summary.headline, /Merged repo#1803/);
		assert.ok(!done.summary.headline.includes("You were resumed because"));
	});
});

describe("NoticeGroupTracker", () => {
	test("keeps a single routine notice standalone and groups 2+ consecutive notices with O(1) updates", () => {
		const tracker = new NoticeGroupTracker();
		const roles: NoticeGroupRole[] = [];
		const updates: number[] = [];
		const push = (msg: CustomMessage) => {
			const idx = roles.length;
			roles.push({ kind: "standalone" });
			updates.push(0);
			tracker.append(msg, (role) => {
				roles[idx] = role;
				updates[idx] = (updates[idx] ?? 0) + 1;
			});
		};

		push(wakeMessage());
		assert.equal(roles[0]?.kind, "standalone");

		push(completionMessage({ preview: "Merged #1803" }));
		assert.equal(roles[0]?.kind, "head");
		assert.equal(roles[1]?.kind, "hidden");
		if (roles[0]?.kind === "head") {
			assert.equal(roles[0].group.total, 2);
			assert.equal(roles[0].group.counts.resumed, 1);
			assert.equal(roles[0].group.counts.finished, 1);
			assert.match(roles[0].group.latestHeadline, /Merged #1803/);
		}

		const updatesBeforeThird = [...updates];
		push(intercomMessage({ fromName: "build-runner", text: "Queued #1804" }));
		assert.equal(roles[2]?.kind, "hidden");
		assert.equal(updates[1], updatesBeforeThird[1], "earlier hidden member must not be touched on append");
		assert.equal(updates[0], (updatesBeforeThird[0] ?? 0) + 1, "only head receives in-place update");
		if (roles[0]?.kind === "head") {
			assert.equal(roles[0].group.total, 3);
			assert.equal(roles[0].group.counts.messages, 1);
			assert.match(roles[0].group.latestHeadline, /build-runner.*Queued #1804/);
		}
	});

	test("display:false reconciliation does not break an active run, while attention items and break() do", () => {
		const tracker = new NoticeGroupTracker();
		const roles: NoticeGroupRole[] = [];
		const push = (msg: CustomMessage) => {
			const idx = roles.length;
			roles.push({ kind: "standalone" });
			tracker.append(msg, (role) => {
				roles[idx] = role;
			});
		};

		push(wakeMessage());
		tracker.append(
			{
				role: "custom",
				customType: "atomic:protected-streaming-reconciliation",
				content: "hidden",
				display: false,
				timestamp: 1005,
			},
			() => {
				throw new Error("display:false message must not invoke sink");
			},
		);
		push(completionMessage({ preview: "Done 1" }));
		assert.equal(roles[0]?.kind, "head");
		assert.equal(roles[1]?.kind, "hidden");

		push(completionMessage({ status: "failed", preview: "Boom" }));
		assert.equal(roles[2]?.kind, "standalone");

		push(wakeMessage());
		push(heartbeatMessage());
		assert.equal(roles[3]?.kind, "head");
		assert.equal(roles[4]?.kind, "hidden");
		if (roles[0]?.kind === "head" && roles[3]?.kind === "head") {
			assert.notEqual(roles[0].group, roles[3].group);
			assert.equal(roles[0].group.total, 2);
			assert.equal(roles[3].group.total, 2);
		}
	});
});

describe("renderNoticeGroupSummaryRow & renderNoticeGroupMemberRow", () => {
	test("renders mixed and single-category summaries as strictly 1 line with expand hint and narrow truncation", () => {
		setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+o" }));
		const group = {
			counts: { finished: 6, resumed: 5, messages: 3, heartbeats: 0 },
			total: 14,
			latestHeadline: "build-runner merged #1803 with all checks green",
			groupExpanded: false,
			collapseEpoch: 0,
			version: 1,
		};

		const wide = renderNoticeGroupSummaryRow(group, 140, 1, false).map((l) => stripTerminalSequences(l));
		assert.equal(wide.length, 1);
		assert.match(wide[0] ?? "", /▸ 14 agent updates · 6 finished · 5 resumed · 3 messages — latest: build-runner/);
		assert.match(wide[0] ?? "", /ctrl\+o to expand/);

		const narrow = renderNoticeGroupSummaryRow(group, 60, 1, false).map((l) => stripTerminalSequences(l));
		assert.equal(narrow.length, 1);
		assert.ok((narrow[0]?.length ?? 0) <= 59, "summary leaves 1 right-edge column clear for the overlay scrollbar");
		assert.match(narrow[0] ?? "", /▸ 14 agent updates/);

		setKeybindings(new KeybindingsManager({ "app.tools.expand": [] }));
		const unbound = renderNoticeGroupSummaryRow(group, 140, 1, false).map((l) => stripTerminalSequences(l));
		assert.equal(unbound.length, 1);
		assert.ok(!(unbound[0] ?? "").includes("ctrl+o"));

		const singleCategory = {
			counts: { finished: 4, resumed: 0, messages: 0, heartbeats: 0 },
			total: 4,
			latestHeadline: "worker: All tests pass",
			groupExpanded: false,
			collapseEpoch: 0,
			version: 1,
		};
		const single = renderNoticeGroupSummaryRow(singleCategory, 120, 1, false).map((l) => stripTerminalSequences(l));
		assert.equal(single.length, 1);
		assert.match(single[0] ?? "", /▸ 4 finished — latest: worker: All tests pass/);
	});

	test("renders expanded header and 1-line member rows", () => {
		const group = {
			counts: { finished: 1, resumed: 1, messages: 0, heartbeats: 0 },
			total: 2,
			latestHeadline: "worker: Done",
			groupExpanded: true,
			collapseEpoch: 0,
			version: 1,
		};
		const header = renderNoticeGroupSummaryRow(group, 100, 1, true).map((l) => stripTerminalSequences(l));
		assert.equal(header.length, 1);
		assert.match(header[0] ?? "", /▾ 2 agent updates · 1 finished · 1 resumed/);

		const wake = classifyBurstNotice(wakeMessage());
		assert.equal(wake.kind, "groupable");
		const firstMember = renderNoticeGroupMemberRow(wake.summary, 100, 1, true).map((l) => stripTerminalSequences(l));
		const nextMember = renderNoticeGroupMemberRow(wake.summary, 100, 1, false).map((l) => stripTerminalSequences(l));
		assert.equal(firstMember.length, 1);
		assert.equal(nextMember.length, 1);
		assert.match(firstMember[0] ?? "", /⎿/);
		assert.ok(!(nextMember[0] ?? "").includes("⎿"));
	});
});
