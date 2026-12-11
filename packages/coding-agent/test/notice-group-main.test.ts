import assert from "node:assert/strict";
import type { AgentMessage } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Container, ScrollView, stripTerminalSequences, Text, WindowedContainer } from "@bastani/atomic-tui";
import { beforeAll, describe, test, vi } from "vitest";
import type { CustomMessage } from "../src/core/messages.js";
import type { SessionEntry } from "../src/core/session-manager.js";
import {
	chatEntriesFromAgentMessages,
	LiveChatEntriesController,
	renderChatMessageEntry,
} from "../src/modes/interactive/components/chat-message-renderer.js";
import { ChatSessionHost } from "../src/modes/interactive/components/chat-session-host.js";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.js";
import { NoticeGroupComponent } from "../src/modes/interactive/components/notice-group-component.js";
import { themedChatHostStyle } from "../src/modes/interactive/components/task-transcript-page.js";
import { handleTranscriptBlockClick } from "../src/modes/interactive/components/transcript-block-clicks.js";
import { WorkingRunMeter } from "../src/modes/interactive/components/working-run-meter.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { StartupChatContainer } from "../src/modes/interactive/interactive-startup-chat-container.js";
import { getEditorTheme, getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.js";

beforeAll(() => initTheme("dark", false));

function makeMode(entriesSource: () => SessionEntry[]) {
	const chatContainer = new WindowedContainer();
	const proto = (name: string) => Reflect.get(InteractiveMode.prototype, name);
	return {
		isInitialized: true,
		programStatus: { handleEvent: vi.fn() },
		resetTranscriptSelection: vi.fn(),
		footer: { invalidate: vi.fn() },
		statusContainer: new Container(),
		pendingMessagesContainer: new Container(),
		chatContainer,
		resourceDisclosureContainer: new Container(),
		startupNoticesContainer: new Container(),
		pendingTools: new Map(),
		workingRunMeter: new WorkingRunMeter(),
		compactionQueuedMessages: [],
		deferredRenderedUserInputs: [],
		deferredRenderedUserInputComponents: new Map(),
		toolOutputExpanded: false,
		hideThinkingBlock: false,
		hiddenThinkingLabel: "thinking",
		outputPad: 1,
		sessionManager: {
			getCwd: () => "/workspace",
			getEntries: entriesSource,
			getLeafId: () => entriesSource().at(-1)?.id ?? null,
			getBranch: entriesSource,
		},
		session: {
			extensionRunner: {
				getMarkdownTransformers: () => [],
				getMessageRenderer: (customType: string) =>
					customType === "intercom_message"
						? (msg: CustomMessage) =>
								new Text(`Message: ${typeof msg.content === "string" ? msg.content : ""}`, 1, 0)
						: undefined,
				getEntryRenderer: () => undefined,
			},
			modelRuntime: { getModel: () => undefined },
		},
		settingsManager: {
			isProjectTrusted: () => true,
			getShowTerminalProgress: () => false,
			getShowCacheMissNotices: () => false,
			getShowImages: () => false,
			getImageWidthCells: () => 80,
			getMermaidRenderingMode: () => "streaming",
			getLatexRenderingEnabled: () => true,
		},
		mermaidMarkdownTransformer: (markdown: string) => markdown,
		mermaidMarkdownTransformerMode: "streaming",
		getMarkdownTransformers: proto("getMarkdownTransformers"),
		getMarkdownThemeWithSettings: () => getMarkdownTheme(),
		getRegisteredToolDefinition: () => undefined,
		getUserMessageText: proto("getUserMessageText"),
		maybeShowAssistantDiagnostics: vi.fn(),
		maybeShowInstallChangeWarning: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		showSessionUserMessage: proto("showSessionUserMessage"),
		consumeDeferredRenderedUserInput: proto("consumeDeferredRenderedUserInput"),
		ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		attachStartupNoticesContainer: proto("attachStartupNoticesContainer"),
		renderSessionEntries: proto("renderSessionEntries"),
		addRenderedChatEntry: proto("addRenderedChatEntry"),
		addMessageToChat: proto("addMessageToChat"),
		chatMessageRenderOptions: proto("chatMessageRenderOptions"),
		rebuildChatFromMessages: proto("rebuildChatFromMessages"),
		toggleToolOutputExpansion: proto("toggleToolOutputExpansion"),
		setToolsExpanded: proto("setToolsExpanded"),
		showStatus: proto("showStatus"),
		showError: proto("showError"),
	};
}

type Mode = ReturnType<typeof makeMode>;

async function emit(mode: Mode, event: object): Promise<void> {
	const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
		this: Mode,
		event: object,
	) => Promise<void>;
	await handleEvent.call(mode, event);
}

function wakeMsg(n: number): CustomMessage {
	return {
		role: "custom",
		customType: "intercom_subagent_wake",
		content: `Resuming subagent \`subagent-scout-12345678-${n}\` (12345678:${n}) for an Intercom message from peer-${n}.`,
		display: true,
		details: {
			childName: `subagent-scout-12345678-${n}`,
			childId: `12345678:${n}`,
			from: { id: `id-${n}`, name: `peer-${n}` },
		},
		timestamp: 1000 + n,
	};
}

function attemptMsg(n: number): CustomMessage {
	return {
		role: "custom",
		customType: "subagent-attempt",
		content: `Subagent worker runs again as task-1-0-${n}.`,
		display: true,
		details: {
			attempts: [{ childId: `c:${n}`, agent: "worker", taskId: `task-1-0-${n}`, reason: "intercom-message" }],
		},
		timestamp: 2000 + n,
	};
}

function doneMsg(n: number, preview: string, status: "completed" | "failed" = "completed"): CustomMessage {
	return {
		role: "custom",
		customType: "task-completion",
		content: `Subagent worker ${status}: task ${n}`,
		display: true,
		details: {
			notification: {
				title: `Subagent worker ${status}: task ${n}`,
				preview,
				status,
				taskId: `task-done-${n}`,
				taskKind: "agent",
				agentName: "worker",
				line: {
					status: status === "completed" ? "success" : "failure",
					label: "Agent",
					outcome: status === "completed" ? "finished" : "failed",
					elapsedMs: 2000,
				},
			},
		},
		timestamp: 3000 + n,
	};
}

function peerMsg(fromName: string, text: string, expectsReply = false): CustomMessage {
	return {
		role: "custom",
		customType: "intercom_message",
		content: text,
		display: true,
		details: {
			from: { id: `peer-${fromName}`, name: fromName, cwd: "/work" },
			message: {
				id: `msg-${fromName}-${text.length}`,
				timestamp: 4000,
				...(expectsReply ? { expectsReply: true } : {}),
				content: { text },
			},
		},
		timestamp: 4000,
	};
}

function heartbeatMsg(count: number, attention?: string): CustomMessage {
	return {
		role: "custom",
		customType: "task-heartbeat",
		content: `♥ Task heartbeat (${count} tasks)`,
		display: true,
		details: {
			scheduledAt: 5000,
			tasks: [
				{
					taskId: "task-hb-1",
					kind: "agent",
					title: "long worker",
					elapsedMs: 900_000,
					intervalMs: 900_000,
					...(attention ? { attention } : {}),
				},
			],
			more: [],
			moreCount: Math.max(0, count - 1),
		},
		timestamp: 5000,
	};
}

function renderLines(container: Container, width = 140): string[] {
	return container.render(width).map((line) => stripTerminalSequences(line).trimEnd());
}

function assertNoDoubleBlankRows(lines: readonly string[]): void {
	for (let i = 1; i < lines.length; i += 1) {
		assert.ok(lines[i] !== "" || lines[i - 1] !== "", `double blank row at ${i}:\n${lines.join("\n")}`);
	}
}

describe("InteractiveMode collapsed burst notice groups", () => {
	test("folds a live burst into one summary row updated in place, breaks on attention items and user/assistant boundaries", async () => {
		const mode = makeMode(() => []);

		// Burst 1: 4 routine notices + 1 hidden display:false reconciliation in the middle
		await emit(mode, { type: "message_start", message: wakeMsg(1) });
		await emit(mode, { type: "message_start", message: attemptMsg(1) });
		await emit(mode, {
			type: "message_start",
			message: {
				role: "custom",
				customType: "atomic:protected-streaming-reconciliation",
				content: "hidden model payload",
				display: false,
				timestamp: 1500,
			},
		});
		await emit(mode, { type: "message_start", message: doneMsg(1, "Merged #1803") });
		await emit(mode, { type: "message_start", message: peerMsg("build-runner", "Queued #1804") });

		let lines = renderLines(mode.chatContainer, 140);
		assert.equal(lines.filter((l) => l.includes("▸ 1 finished · 2 resumed · 1 message")).length, 1, lines.join("\n"));
		assert.match(
			lines.find((l) => l.includes("▸ 1 finished · 2 resumed · 1 message")) ?? "",
			/▸ 1 finished · 2 resumed · 1 message — build-runner: Queued #1804/,
		);
		assertNoDoubleBlankRows(lines);

		// Attention item 1: failed subagent completion MUST stay visible standalone and break the group
		await emit(mode, { type: "message_start", message: doneMsg(2, "Tests failed with exit 1", "failed") });
		// Attention item 2: intercom ask (expectsReply: true) MUST stay visible standalone
		await emit(mode, { type: "message_start", message: peerMsg("ops-worker", "Approve deploy?", true) });
		// Attention item 3: heartbeat with attention string MUST stay visible standalone
		await emit(mode, { type: "message_start", message: heartbeatMsg(2, "stalled 10m") });

		// Burst 2: 2 routine notices after attention items form a separate group
		await emit(mode, { type: "message_start", message: heartbeatMsg(3) });
		await emit(mode, { type: "message_start", message: doneMsg(3, "All clean") });

		lines = renderLines(mode.chatContainer, 140);
		assert.equal(lines.filter((l) => l.includes("▸ 1 finished · 2 resumed · 1 message")).length, 1, lines.join("\n"));
		assert.equal(lines.filter((l) => l.includes("▸ 1 finished · 1 heartbeat")).length, 1, lines.join("\n"));
		assert.ok(
			lines.some((l) => l.includes("failed") && l.includes("worker")),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((l) => l.includes("Approve deploy?")),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((l) => l.includes("Task heartbeat")),
			lines.join("\n"),
		);
		assertNoDoubleBlankRows(lines);

		// Ctrl+O expands all groups to show full bodies, then collapses back cleanly
		mode.toggleToolOutputExpansion();
		lines = renderLines(mode.chatContainer, 140);
		assert.ok(
			lines.some((l) => l.includes("▾ 1 finished · 2 resumed · 1 message")),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((l) => l.includes("Merged #1803")),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((l) => l.includes("Queued #1804")),
			lines.join("\n"),
		);
		assert.ok(
			lines.some((l) => l.includes("▾ 1 finished · 1 heartbeat")),
			lines.join("\n"),
		);

		mode.toggleToolOutputExpansion();
		lines = renderLines(mode.chatContainer, 140);
		assert.equal(lines.filter((l) => l.includes("▸ 1 finished · 2 resumed · 1 message")).length, 1, lines.join("\n"));
		assert.equal(lines.filter((l) => l.includes("▸ 1 finished · 1 heartbeat")).length, 1, lines.join("\n"));
	});

	test("notices arriving mid-stream before streamingComponent still fold into one group", async () => {
		const mode = makeMode(() => []);
		const assistant = fauxAssistantMessage([fauxText("Working on it...")]);
		await emit(mode, { type: "message_start", message: { ...assistant, content: [] } });
		await emit(mode, { type: "message_start", message: wakeMsg(1) });
		await emit(mode, { type: "message_start", message: wakeMsg(2) });
		await emit(mode, { type: "message_start", message: doneMsg(1, "Finished check") });
		await emit(mode, {
			type: "message_update",
			message: assistant,
			assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Working on it..." },
		});
		await emit(mode, { type: "message_end", message: assistant });

		const lines = renderLines(mode.chatContainer, 140);
		assert.equal(lines.filter((l) => l.includes("▸ 1 finished · 2 resumed")).length, 1, lines.join("\n"));
		assert.ok(
			lines.some((l) => l.includes("Working on it...")),
			lines.join("\n"),
		);
		assertNoDoubleBlankRows(lines);
	});

	test("session reopen / rebuildChatFromMessages groups saved bursts identically and preserves model context byte-for-byte", async () => {
		const rawMessages: CustomMessage[] = [
			wakeMsg(1),
			attemptMsg(1),
			doneMsg(1, "First done"),
			doneMsg(2, "Second failed", "failed"),
			peerMsg("docs-worker", "Docs approved"),
			doneMsg(3, "Third done"),
		];
		const snapshotBefore = JSON.stringify(rawMessages);

		const savedEntries: SessionEntry[] = rawMessages.map((msg, index) => ({
			type: "custom_message",
			id: `e${index}`,
			parentId: index === 0 ? null : `e${index - 1}`,
			timestamp: new Date(1000 + index).toISOString(),
			customType: msg.customType,
			content: msg.content,
			display: msg.display,
			details: msg.details,
		}));

		const mode = makeMode(() => savedEntries);
		mode.rebuildChatFromMessages();

		let lines = renderLines(mode.chatContainer, 140);
		assert.equal(lines.filter((l) => l.includes("▸ 1 finished · 2 resumed")).length, 1, lines.join("\n"));
		assert.ok(
			lines.some((l) => l.includes("Second failed")),
			lines.join("\n"),
		);
		assert.equal(lines.filter((l) => l.includes("▸ 1 finished · 1 message")).length, 1, lines.join("\n"));
		assertNoDoubleBlankRows(lines);

		// A new live notice arriving right after reopen joins the reopened tail group in place!
		await emit(mode, { type: "message_start", message: doneMsg(4, "Fourth done live") });
		lines = renderLines(mode.chatContainer, 140);
		assert.equal(
			lines.filter((l) => l.includes("▸ 2 finished · 1 message — worker: Fourth done live")).length,
			1,
			lines.join("\n"),
		);

		// Persisted / model messages are untouched byte-for-byte.
		assert.equal(JSON.stringify(rawMessages), snapshotBefore);
	});

	test("click on collapsed group opens compact member list via handleTranscriptBlockClick without jumping scroll", async () => {
		const mode = makeMode(() => []);
		// Populate earlier transcript rows so we can scroll up
		for (let i = 0; i < 15; i += 1) {
			mode.chatContainer.addChild(new Text(`Earlier history line ${i}`, 1, 0));
		}
		await emit(mode, { type: "message_start", message: wakeMsg(1) });
		await emit(mode, { type: "message_start", message: doneMsg(1, "Summary A\nFull detail A") });

		// Scroll up and append 10 more burst notices: scrollTop must stay pinned with zero jump!
		const scrollView = new ScrollView(mode.chatContainer, { followEnd: true });
		const firstLayout = mode.chatContainer.layoutWindow({ width: 120, top: 0, height: 10, followEnd: true });
		scrollView.updateLayout(firstLayout.length, 10, () => {}, firstLayout.top);
		scrollView.scrollTo(2, { disableFollow: true });
		assert.equal(scrollView.isFollowingEnd, false);
		assert.equal(scrollView.scrollTop, 2);

		for (let i = 2; i <= 11; i += 1) {
			await emit(mode, { type: "message_start", message: doneMsg(i, `Summary ${i}`) });
		}
		const afterLayout = mode.chatContainer.layoutWindow({
			width: 120,
			top: scrollView.scrollTop,
			height: 10,
			followEnd: scrollView.isFollowingEnd,
		});
		scrollView.updateLayout(afterLayout.length, 10, () => {}, afterLayout.top);
		assert.equal(
			scrollView.scrollTop,
			2,
			"appending to a collapsed tail group must not shift scrollTop while scrolled up",
		);

		// Click the collapsed group summary row via handleTranscriptBlockClick
		const renderedBefore = renderLines(mode.chatContainer, 120);
		const summaryRowIndex = renderedBefore.findIndex((line) => line.includes("▸ 11 finished · 1 resumed"));
		assert.ok(summaryRowIndex >= 0, renderedBefore.join("\n"));

		const mouseEvent = {
			type: "click" as const,
			button: "left" as const,
			clicks: 1,
			x: 5,
			y: summaryRowIndex,
			screenX: 5,
			screenY: summaryRowIndex,
			width: 120,
			height: renderedBefore.length,
			shift: false,
			alt: false,
			ctrl: false,
		};
		const res = handleTranscriptBlockClick(mode.chatContainer, mode.chatContainer, mouseEvent, () => 120);
		assert.ok(res?.handled && res.whenSingleClick);
		res.whenSingleClick();

		const renderedAfter = renderLines(mode.chatContainer, 120);
		assert.ok(
			renderedAfter.some((line) => line.includes("▾ 11 finished · 1 resumed")),
			renderedAfter.join("\n"),
		);
		assert.ok(
			renderedAfter.some((line) => line.includes("Woke scout-12345678-1")),
			renderedAfter.join("\n"),
		);
		assert.ok(
			renderedAfter.some((line) => line.includes("Summary 11")),
			renderedAfter.join("\n"),
		);
		// Individual member full detail stays hidden until clicked
		assert.ok(!renderedAfter.some((line) => line.includes("Full detail A")));

		// Click member 0 to open full body, collapse via header, reopen, then append a new notice:
		// member 0 must remain compact (no accidental reopen on append).
		const groupComp = mode.chatContainer.children.find((child) => child instanceof NoticeGroupComponent);
		assert.ok(groupComp instanceof NoticeGroupComponent);
		assert.equal(groupComp.toggleClickAtRow(2, 120), true);
		assert.equal(groupComp.toggleClickAtRow(1, 120), false);
		assert.equal(groupComp.toggleClickAtRow(1, 120), true);
		await emit(mode, { type: "message_start", message: doneMsg(12, "Summary 12") });
		const afterAppend = renderLines(mode.chatContainer, 120);
		assert.ok(afterAppend.some((line) => line.includes("▾ 12 finished · 1 resumed")));
		assert.ok(!afterAppend.some((line) => line.includes("Full detail A")));
	});

	test("appending the 65th collapsed wake performs O(1) render work in both main WindowedContainer and embedded ChatSessionHost", async () => {
		// 1. Main InteractiveMode WindowedContainer
		const mode = makeMode(() => []);
		for (let i = 1; i <= 64; i += 1) {
			await emit(mode, { type: "message_start", message: wakeMsg(i) });
		}
		mode.chatContainer.layoutWindow({ width: 100, height: 12, top: 0, followEnd: true });

		const customRenderSpy = vi.spyOn(CustomMessageComponent.prototype, "render");
		const groupRenderSpy = vi.spyOn(NoticeGroupComponent.prototype, "render");
		try {
			await emit(mode, { type: "message_start", message: wakeMsg(65) });
			const layout = mode.chatContainer.layoutWindow({ width: 100, height: 12, top: 0, followEnd: true });
			const painted = Array.from({ length: layout.length }, (_, row) =>
				stripTerminalSequences(layout.at(row) ?? ""),
			);
			assert.ok(
				painted.some((line) => line.includes("▸ 65 subagents resumed")),
				painted.join("\n"),
			);
			assert.equal(
				customRenderSpy.mock.calls.length,
				0,
				"main collapsed append must not call CustomMessageComponent.render on folded members",
			);
			assert.ok(
				groupRenderSpy.mock.calls.length <= 2,
				`expected O(1) NoticeGroupComponent.render calls, got ${groupRenderSpy.mock.calls.length}`,
			);
		} finally {
			customRenderSpy.mockRestore();
			groupRenderSpy.mockRestore();
		}

		// 2. Embedded ChatSessionHost
		let toolOutputExpanded = false;
		const host = new ChatSessionHost({
			style: themedChatHostStyle(),
			editorTheme: getEditorTheme(),
			getChatRenderSettings: () => ({ toolOutputExpanded }),
		});
		try {
			for (let i = 1; i <= 64; i += 1) {
				host.applyAgentEvent({ type: "message_start", message: wakeMsg(i) });
			}
			host.renderBody(100, 12);
			const embeddedSpy = vi.spyOn(CustomMessageComponent.prototype, "render");
			try {
				host.applyAgentEvent({ type: "message_start", message: wakeMsg(65) });
				const body = host.renderBody(100, 12).map((line) => stripTerminalSequences(line));
				assert.ok(
					body.some((line) => line.includes("▸ 65 subagents resumed")),
					body.join("\n"),
				);
				assert.ok(
					embeddedSpy.mock.calls.length <= 2,
					`expected <= 2 CustomMessageComponent.render calls on 65th embedded append (head + new member), got ${embeddedSpy.mock.calls.length}`,
				);
			} finally {
				embeddedSpy.mockRestore();
			}

			// 3. Embedded new groups inherit active Ctrl+O (toolOutputExpanded = true) on live append and replaceMessages
			toolOutputExpanded = true;
			host.toolOutputToggled();
			host.applyAgentEvent({
				type: "message_start",
				message: { role: "user", content: "next turn", timestamp: 9000 },
			});
			host.applyAgentEvent({ type: "message_start", message: wakeMsg(66) });
			host.applyAgentEvent({ type: "message_start", message: wakeMsg(67) });
			const expandedLive = host.renderBody(120, 24).map((line) => stripTerminalSequences(line));
			assert.ok(
				expandedLive.some((line) => line.includes("▾ 2 subagents resumed")),
				expandedLive.join("\n"),
			);
			assert.ok(!expandedLive.some((line) => line.includes("▸ 2 subagents resumed")), expandedLive.join("\n"));

			host.replaceMessages([wakeMsg(70), wakeMsg(71)]);
			const expandedReplaced = host.renderBody(120, 24).map((line) => stripTerminalSequences(line));
			assert.ok(
				expandedReplaced.some((line) => line.includes("▾ 2 subagents resumed")),
				expandedReplaced.join("\n"),
			);
			assert.ok(
				!expandedReplaced.some((line) => line.includes("▸ 2 subagents resumed")),
				expandedReplaced.join("\n"),
			);
		} finally {
			host.dispose();
		}
	});

	test("full-body custom renderer clicks reach the renderer first without collapsing in both main and embedded transcripts", () => {
		const runMain = (grouped: boolean) => {
			const invoked: string[] = [];
			const box = new StartupChatContainer();
			box.releaseStartupOutput();
			const mode = {
				...makeMode(() => []),
				chatContainer: box,
				toolOutputExpanded: true,
				session: {
					extensionRunner: {
						getMarkdownTransformers: () => [],
						getMessageRenderer: () => (message: CustomMessage) => {
							const id = String(
								(message.details as { message?: { id?: string } } | undefined)?.message?.id ?? "unknown",
							);
							return Object.assign(new Text(`renderer action ${id}`, 1, 0), {
								handleMouse: () => ({
									handled: true,
									whenSingleClick: () => {
										invoked.push(id);
									},
								}),
							});
						},
						getEntryRenderer: () => undefined,
					},
					modelRuntime: { getModel: () => undefined },
				},
			};
			const count = grouped ? 3 : 1;
			for (let i = 0; i < count; i += 1) {
				const msg: CustomMessage = {
					role: "custom",
					customType: "intercom_message",
					display: true,
					content: `info ${i}`,
					timestamp: i + 1,
					details: {
						from: { id: "s", name: "peer" },
						message: { id: `note-${i}`, timestamp: i + 1, content: { text: `info ${i}` } },
					},
				};
				mode.addMessageToChat(msg);
			}
			const width = 100;
			const lines = renderLines(box, width);
			for (let i = 0; i < count; i += 1) {
				const y = lines.findIndex((line) => line.includes(`renderer action note-${i}`));
				assert.ok(y >= 0, lines.join("\n"));
				const click = box.handleMouse({
					type: "click",
					button: "left",
					clicks: 1,
					x: 3,
					y,
					screenX: 3,
					screenY: y,
					width,
					height: lines.length,
					shift: false,
					alt: false,
					ctrl: false,
				});
				assert.ok(click?.handled);
				click?.whenSingleClick?.();
			}
			const afterClick = renderLines(box, width);
			assert.ok(
				afterClick.some((line) => line.includes("renderer action note-0")),
				afterClick.join("\n"),
			);
			if (grouped) {
				assert.ok(
					afterClick.some((line) => line.includes("renderer action note-2")),
					afterClick.join("\n"),
				);
				const headerY = afterClick.findIndex((line) => line.includes("▾ 3 messages"));
				assert.ok(headerY >= 0, afterClick.join("\n"));
				const headerClick = box.handleMouse({
					type: "click",
					button: "left",
					clicks: 1,
					x: 3,
					y: headerY,
					screenX: 3,
					screenY: headerY,
					width,
					height: afterClick.length,
					shift: false,
					alt: false,
					ctrl: false,
				});
				headerClick?.whenSingleClick?.();
				assert.ok(renderLines(box, width).some((line) => line.includes("▸ 3 messages")));
			}
			return invoked;
		};

		assert.deepEqual(runMain(false), ["note-0"]);
		assert.deepEqual(runMain(true), ["note-0", "note-1", "note-2"]);

		const runEmbedded = (grouped: boolean) => {
			const invoked: string[] = [];
			const host = new ChatSessionHost({
				style: themedChatHostStyle(),
				editorTheme: getEditorTheme(),
				getChatRenderSettings: () => ({
					toolOutputExpanded: true,
					getCustomMessageRenderer: () => (message: CustomMessage) => {
						const id = String(
							(message.details as { message?: { id?: string } } | undefined)?.message?.id ?? "unknown",
						);
						return Object.assign(new Text(`embedded action ${id}`, 1, 0), {
							handleMouse: () => ({
								handled: true,
								whenSingleClick: () => {
									invoked.push(id);
								},
							}),
						});
					},
				}),
			});
			try {
				for (let i = 0; i < (grouped ? 2 : 1); i += 1) {
					host.applyAgentEvent({
						type: "message_start",
						message: {
							role: "custom",
							customType: "intercom_message",
							display: true,
							content: `info ${i}`,
							timestamp: i + 1,
							details: {
								from: { id: "s", name: "peer" },
								message: { id: `emb-${i}`, timestamp: i + 1, content: { text: `info ${i}` } },
							},
						},
					});
				}
				const width = 100;
				const body = host.renderBody(width, 20).map((line) => stripTerminalSequences(line));
				for (let i = 0; i < (grouped ? 2 : 1); i += 1) {
					const y = body.findIndex((line) => line.includes(`embedded action emb-${i}`));
					assert.ok(y >= 0, body.join("\n"));
					const click = host.handleBodyClick({
						type: "click",
						button: "left",
						clicks: 1,
						x: 3,
						y,
						screenX: 3,
						screenY: y,
						width,
						height: 20,
						shift: false,
						alt: false,
						ctrl: false,
					});
					assert.ok(click?.handled);
					click?.whenSingleClick?.();
				}
				const afterBody = host.renderBody(width, 20).map((line) => stripTerminalSequences(line));
				assert.ok(
					afterBody.some((line) => line.includes("embedded action emb-0")),
					afterBody.join("\n"),
				);
				if (grouped) {
					assert.ok(
						afterBody.some((line) => line.includes("embedded action emb-1")),
						afterBody.join("\n"),
					);
					const headerY = afterBody.findIndex((line) => line.includes("▾ 2 messages"));
					assert.ok(headerY >= 0, afterBody.join("\n"));
					const headerClick = host.handleBodyClick({
						type: "click",
						button: "left",
						clicks: 1,
						x: 3,
						y: headerY,
						screenX: 3,
						screenY: headerY,
						width,
						height: 20,
						shift: false,
						alt: false,
						ctrl: false,
					});
					headerClick?.whenSingleClick?.();
					const collapsedBody = host.renderBody(width, 20).map((line) => stripTerminalSequences(line));
					assert.ok(
						collapsedBody.some((line) => line.includes("▸ 2 messages")),
						collapsedBody.join("\n"),
					);
				}
				return invoked;
			} finally {
				host.dispose();
			}
		};

		assert.deepEqual(runEmbedded(false), ["emb-0"]);
		assert.deepEqual(runEmbedded(true), ["emb-0", "emb-1"]);

		// Embedded grouped expanded tool calls dispatch to the actual hit tool, not the group head
		const toolInvoked: string[] = [];
		const makeToolRow = (text: string, interactive: boolean) => {
			const c = new Text(text, 0, 0);
			return interactive
				? Object.assign(c, {
						handleMouse: () => ({ handled: true, whenSingleClick: () => toolInvoked.push(text) }),
					})
				: c;
		};
		const toolHost = new ChatSessionHost({
			style: themedChatHostStyle(),
			editorTheme: getEditorTheme(),
			getChatRenderSettings: () => ({
				toolOutputExpanded: true,
				getToolDefinition: () => ({
					renderShell: "self",
					renderCall: (args: { command?: string }) => makeToolRow(`Title ${args.command ?? ""}`, false),
					renderResult: (result: { content: Array<{ type: string; text?: string }> }) =>
						makeToolRow(`Action ${result.content[0]?.text ?? ""}`, true),
				}),
			}),
		});
		try {
			toolHost.replaceMessages([
				fauxAssistantMessage(
					[
						fauxToolCall("bash", { command: "first" }, { id: "first" }),
						fauxToolCall("bash", { command: "second" }, { id: "second" }),
					],
					{ stopReason: "toolUse" },
				),
				{
					role: "toolResult",
					toolName: "bash",
					toolCallId: "first",
					content: [{ type: "text", text: "first" }],
					timestamp: 10,
					isError: false,
				},
				{
					role: "toolResult",
					toolName: "bash",
					toolCallId: "second",
					content: [{ type: "text", text: "second" }],
					timestamp: 11,
					isError: false,
				},
			]);
			const toolBody = toolHost.renderBody(100, 35).map((line) => stripTerminalSequences(line));
			const secondY = toolBody.findIndex((line) => line.includes("Action second"));
			assert.ok(secondY >= 0, toolBody.join("\n"));
			const secondClick = toolHost.handleBodyClick({
				type: "click",
				button: "left",
				clicks: 1,
				x: 3,
				y: secondY,
				screenX: 3,
				screenY: secondY,
				width: 100,
				height: 35,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.ok(secondClick?.handled);
			secondClick?.whenSingleClick?.();
			assert.deepEqual(toolInvoked, ["Action second"]);
		} finally {
			toolHost.dispose();
		}

		// Main StartupChatContainer two grouped expanded tool calls also dispatch to the second tool
		const mainToolInvoked: string[] = [];
		const mainToolBox = new StartupChatContainer();
		mainToolBox.releaseStartupOutput();
		const mainToolMode = {
			...makeMode(() => []),
			chatContainer: mainToolBox,
			toolOutputExpanded: true,
			getRegisteredToolDefinition: () => ({
				renderShell: "self" as const,
				renderCall: (args: { command?: string }) => makeToolRow(`MainTitle ${args.command ?? ""}`, false),
				renderResult: (result: { content: Array<{ type: string; text?: string }> }) => {
					const label = `MainAction ${result.content[0]?.text ?? ""}`;
					return Object.assign(new Text(label, 0, 0), {
						handleMouse: () => ({
							handled: true,
							whenSingleClick: () => mainToolInvoked.push(label),
						}),
					});
				},
			}),
		};
		for (const id of ["first", "second"]) {
			mainToolMode.addRenderedChatEntry({
				role: "tool",
				kind: "tool",
				toolName: "read",
				toolCallId: id,
				args: { command: id },
				result: {
					role: "toolResult",
					toolCallId: id,
					toolName: "read",
					content: [{ type: "text", text: id }],
					isError: false,
					timestamp: 10,
				},
				isPartial: false,
				argsComplete: true,
				groupRole: id === "first" ? { kind: "head", clauses: [{ family: "read", count: 2 }] } : { kind: "hidden" },
			});
		}
		const mainToolLines = renderLines(mainToolBox, 100);
		const mainSecondY = mainToolLines.findIndex((line) => line.includes("MainAction second"));
		assert.ok(mainSecondY >= 0, mainToolLines.join("\n"));
		const mainSecondClick = mainToolBox.handleMouse({
			type: "click",
			button: "left",
			clicks: 1,
			x: 3,
			y: mainSecondY,
			screenX: 3,
			screenY: mainSecondY,
			width: 100,
			height: mainToolLines.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.ok(mainSecondClick?.handled);
		mainSecondClick?.whenSingleClick?.();
		assert.deepEqual(mainToolInvoked, ["MainAction second"]);

		// Main StartupChatContainer suppresses click dispatch (and never refreshes stale spans via clickArea)
		// after a member shift that has not been painted yet.
		const staleInvoked: string[] = [];
		const staleBox = new StartupChatContainer();
		staleBox.releaseStartupOutput();
		const makeStaleItem = (id: string) => ({
			component: new CustomMessageComponent(
				{
					role: "custom",
					customType: "intercom_message",
					display: true,
					content: id,
					timestamp: 1,
					details: { from: { id: "s", name: "peer" }, message: { id, timestamp: 1, content: { text: id } } },
				},
				() =>
					Object.assign(new Text(`stale-${id}`, 1, 0), {
						handleMouse: () => ({ handled: true, whenSingleClick: () => staleInvoked.push(`stale-${id}`) }),
					}),
			),
			summary: {
				category: "messages" as const,
				headline: id,
				glyph: "›",
				glyphColor: "muted" as const,
				compactLabel: id,
			},
		});
		const staleGroup = new NoticeGroupComponent(
			{
				counts: { finished: 0, resumed: 0, messages: 2, heartbeats: 0 },
				total: 2,
				latestHeadline: "m1",
				groupExpanded: true,
				collapseEpoch: 0,
				version: 1,
			},
			[makeStaleItem("m0"), makeStaleItem("m1")],
			1,
			() => {},
			true,
		);
		staleBox.addChild(staleGroup);
		const paintedBeforeShift = renderLines(staleBox, 100);
		const m0Row = paintedBeforeShift.findIndex((line) => line.includes("stale-m0"));
		assert.ok(m0Row >= 0, paintedBeforeShift.join("\n"));

		// Shift painted member positions by prepending a new member WITHOUT repainting staleBox.
		staleGroup.prependMember(makeStaleItem("prepended").component, makeStaleItem("prepended").summary);
		const staleClick1 = staleBox.handleMouse({
			type: "click",
			button: "left",
			clicks: 1,
			x: 3,
			y: m0Row,
			screenX: 3,
			screenY: m0Row,
			width: 100,
			height: paintedBeforeShift.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(
			staleClick1,
			undefined,
			"first click through StartupChatContainer must be suppressed on stale spans",
		);
		// A second click before repaint must STILL be suppressed (clickArea must not have refreshed spans).
		const staleClick2 = staleBox.handleMouse({
			type: "click",
			button: "left",
			clicks: 1,
			x: 3,
			y: m0Row,
			screenX: 3,
			screenY: m0Row,
			width: 100,
			height: paintedBeforeShift.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(staleClick2, undefined, "subsequent clicks before repaint must stay suppressed");
		assert.deepEqual(staleInvoked, []);

		// Once the shifted layout IS painted, clicking the new row invokes the exact painted member.
		const paintedAfterShift = renderLines(staleBox, 100);
		const prependedRow = paintedAfterShift.findIndex((line) => line.includes("stale-prepended"));
		assert.ok(prependedRow >= 0, paintedAfterShift.join("\n"));
		const freshClick = staleBox.handleMouse({
			type: "click",
			button: "left",
			clicks: 1,
			x: 3,
			y: prependedRow,
			screenX: 3,
			screenY: prependedRow,
			width: 100,
			height: paintedAfterShift.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.ok(freshClick?.handled);
		freshClick?.whenSingleClick?.();
		assert.deepEqual(staleInvoked, ["stale-prepended"]);

		// Deferred single-click pins clicked member identity across row shifts in both main and embedded transcripts
		const shiftBox = new StartupChatContainer();
		shiftBox.releaseStartupOutput();
		const shiftMode = {
			...makeMode(() => []),
			chatContainer: shiftBox,
			toolOutputExpanded: true,
			session: {
				extensionRunner: {
					getMarkdownTransformers: () => [],
					getMessageRenderer: () => (message: CustomMessage) =>
						new Text(
							`shift-row ${(message.details as { message?: { id?: string } } | undefined)?.message?.id ?? ""}`,
							1,
							0,
						),
					getEntryRenderer: () => undefined,
				},
				modelRuntime: { getModel: () => undefined },
			},
		};
		for (const id of ["m0", "m1"]) {
			shiftMode.addMessageToChat({
				role: "custom",
				customType: "intercom_message",
				display: true,
				content: id,
				timestamp: 1,
				details: { from: { id: "s", name: "peer" }, message: { id, timestamp: 1, content: { text: id } } },
			});
		}
		const shiftLinesBefore = renderLines(shiftBox, 100);
		const m0ShiftY = shiftLinesBefore.findIndex((line) => line.includes("shift-row m0"));
		assert.ok(m0ShiftY >= 0, shiftLinesBefore.join("\n"));
		const deferredMain = shiftBox.handleMouse({
			type: "click",
			button: "left",
			clicks: 1,
			x: 3,
			y: m0ShiftY,
			screenX: 3,
			screenY: m0ShiftY,
			width: 100,
			height: shiftLinesBefore.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.ok(deferredMain?.whenSingleClick);
		// Shift member rows during the single-click delay by prepending a new notice + repainting
		const shiftGroup = shiftBox.children[0] as NoticeGroupComponent;
		shiftGroup.prependMember(makeStaleItem("inserted").component, makeStaleItem("inserted").summary);
		renderLines(shiftBox, 100);
		deferredMain.whenSingleClick();
		const shiftLinesAfter = renderLines(shiftBox, 100);
		assert.ok(
			shiftLinesAfter.some((line) => line.includes("▾ 2 messages")),
			shiftLinesAfter.join("\n"),
		);
		assert.ok(
			shiftLinesAfter.some((line) => line.includes("stale-inserted")),
			"inserted member must stay expanded",
		);
		assert.ok(
			shiftLinesAfter.some((line) => line.includes("shift-row m1")),
			"unclicked m1 must stay expanded",
		);
		assert.ok(!shiftLinesAfter.some((line) => line.includes("shift-row m0")), "originally clicked m0 must collapse");

		// Embedded ChatSessionHost deferred single-click pins entry identity across row insertion during delay
		const shiftHost = new ChatSessionHost({
			style: themedChatHostStyle(),
			editorTheme: getEditorTheme(),
			getChatRenderSettings: () => ({
				toolOutputExpanded: true,
				getCustomMessageRenderer: () => (message: CustomMessage) =>
					new Text(
						`emb-shift ${(message.details as { message?: { id?: string } } | undefined)?.message?.id ?? ""}`,
						1,
						0,
					),
			}),
		});
		try {
			for (const id of ["e0", "e1"]) {
				shiftHost.applyAgentEvent({
					type: "message_start",
					message: {
						role: "custom",
						customType: "intercom_message",
						display: true,
						content: id,
						timestamp: 1,
						details: { from: { id: "s", name: "peer" }, message: { id, timestamp: 1, content: { text: id } } },
					},
				});
			}
			const embBefore = shiftHost.renderBody(100, 20).map((line) => stripTerminalSequences(line));
			const e1Y = embBefore.findIndex((line) => line.includes("emb-shift e1"));
			assert.ok(e1Y >= 0, embBefore.join("\n"));
			const deferredEmb = shiftHost.handleBodyClick({
				type: "click",
				button: "left",
				clicks: 1,
				x: 3,
				y: e1Y,
				screenX: 3,
				screenY: e1Y,
				width: 100,
				height: 20,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.ok(deferredEmb?.whenSingleClick);
			shiftHost.prependMessages([{ role: "user", content: "earlier prompt shifting rows", timestamp: 0 }]);
			shiftHost.renderBody(100, 20);
			deferredEmb.whenSingleClick();
			const embAfter = shiftHost.renderBody(100, 20).map((line) => stripTerminalSequences(line));
			assert.ok(
				embAfter.some((line) => line.includes("emb-shift e0")),
				"unclicked e0 must stay expanded",
			);
			assert.ok(!embAfter.some((line) => line.includes("emb-shift e1")), "originally clicked e1 must collapse");
		} finally {
			shiftHost.dispose();
		}

		// Embedded header click does not collapse a different group after offscreen separator discard regroups entries
		const regroupHost = new ChatSessionHost({
			style: themedChatHostStyle(),
			editorTheme: getEditorTheme(),
			getChatRenderSettings: () => ({
				toolOutputExpanded: true,
				getCustomMessageRenderer: () => (message: CustomMessage) =>
					new Text(
						`regroup ${(message.details as { message?: { id?: string } } | undefined)?.message?.id ?? ""}`,
						1,
						0,
					),
			}),
		});
		const mkPeer = (id: string): CustomMessage => ({
			role: "custom",
			customType: "intercom_message",
			display: true,
			content: id,
			timestamp: 1,
			details: { from: { id: "s", name: "peer" }, message: { id, timestamp: 1, content: { text: id } } },
		});
		try {
			regroupHost.replaceMessages([mkPeer("a"), mkPeer("b")]);
			const separator = regroupHost.showSavedPage([{ role: "user", content: "sep", timestamp: 1 }], "older");
			regroupHost.prependMessages([mkPeer("x"), mkPeer("y")]);
			regroupHost.renderBody(100, 30);
			regroupHost.scrollToBottom();
			const view = regroupHost.renderBody(100, 4).map((line) => stripTerminalSequences(line));
			const headerY = view.findIndex((line) => line.includes("▾ 2 messages"));
			assert.ok(headerY >= 0, view.join("\n"));
			const pendingHeaderClick = regroupHost.handleBodyClick({
				type: "click",
				button: "left",
				clicks: 1,
				x: 3,
				y: headerY,
				screenX: 3,
				screenY: headerY,
				width: 100,
				height: 4,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.ok(pendingHeaderClick?.whenSingleClick);
			separator.discard();
			const afterDiscard = regroupHost.renderBody(100, 30).map((line) => stripTerminalSequences(line));
			assert.ok(
				afterDiscard.some((line) => line.includes("▾ 4 messages")),
				afterDiscard.join("\n"),
			);
			pendingHeaderClick.whenSingleClick();
			const afterClick = regroupHost.renderBody(100, 30).map((line) => stripTerminalSequences(line));
			assert.ok(
				afterClick.some((line) => line.includes("▾ 4 messages")),
				"header click for old [a,b] group must not collapse regrouped [x,y,a,b] group",
			);
		} finally {
			regroupHost.dispose();
		}

		// Main StartupChatContainer deferred header click does not collapse a replacement group after eviction/clear
		const evictBox = new StartupChatContainer();
		evictBox.releaseStartupOutput();
		const evictMode = {
			...makeMode(() => []),
			chatContainer: evictBox,
			toolOutputExpanded: true,
			session: {
				extensionRunner: {
					getMarkdownTransformers: () => [],
					getMessageRenderer: () => (message: CustomMessage) =>
						new Text(
							`evict ${(message.details as { message?: { id?: string } } | undefined)?.message?.id ?? ""}`,
							1,
							0,
						),
					getEntryRenderer: () => undefined,
				},
				modelRuntime: { getModel: () => undefined },
			},
		};
		for (const id of ["a", "b"]) evictMode.addMessageToChat(mkPeer(id));
		const evictLines = renderLines(evictBox, 100);
		const evictHeaderY = evictLines.findIndex((line) => line.includes("▾ 2 messages"));
		assert.ok(evictHeaderY >= 0, evictLines.join("\n"));
		const pendingMainHeaderClick = evictBox.handleMouse({
			type: "click",
			button: "left",
			clicks: 1,
			x: 3,
			y: evictHeaderY,
			screenX: 3,
			screenY: evictHeaderY,
			width: 100,
			height: evictLines.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.ok(pendingMainHeaderClick?.whenSingleClick);
		evictBox.clear();
		for (const id of ["x", "y", "a", "b"]) evictMode.addMessageToChat(mkPeer(id));
		renderLines(evictBox, 100);
		pendingMainHeaderClick.whenSingleClick();
		assert.ok(
			renderLines(evictBox, 100).some((line) => line.includes("▾ 4 messages")),
			"pending click from evicted group must not collapse replacement group",
		);
	});
});

describe("ChatMessageEntry & LiveChatEntriesController notice grouping", () => {
	test("groups consecutive burst custom messages identically in chatEntriesFromAgentMessages and LiveChatEntriesController", () => {
		const messages: AgentMessage[] = [
			wakeMsg(1),
			doneMsg(1, "Subagent A done"),
			peerMsg("release-bot", "Tagged 0.11.0"),
			{ role: "user", content: "continue", timestamp: 6000 },
			doneMsg(2, "Subagent B done"),
			doneMsg(3, "Subagent C done"),
		];
		const entries = chatEntriesFromAgentMessages(messages);
		assert.equal(entries.length, 6);
		const e0 = entries[0]!;
		const e1 = entries[1]!;
		const e2 = entries[2]!;
		const e4 = entries[4]!;
		const e5 = entries[5]!;
		assert.equal(e0.kind, "custom");
		assert.equal(e1.kind, "custom");
		assert.equal(e2.kind, "custom");
		assert.equal(e4.kind, "custom");
		assert.equal(e5.kind, "custom");
		assert.equal(e0.noticeGroupRole?.kind, "head");
		assert.equal(e1.noticeGroupRole?.kind, "hidden");
		assert.equal(e2.noticeGroupRole?.kind, "hidden");
		assert.equal(e4.noticeGroupRole?.kind, "head");
		assert.equal(e5.noticeGroupRole?.kind, "hidden");

		const headComp = renderChatMessageEntry(e0, {
			ui: { requestRender: () => {} },
			cwd: "/workspace",
		});
		assert.ok(headComp instanceof CustomMessageComponent);
		const headLines = headComp.render(140).map((line) => stripTerminalSequences(line).trimEnd());
		assert.match(headLines[1] ?? "", /▸ 1 finished · 1 resumed · 1 message/);

		// LiveChatEntriesController matches batch grouping
		const liveEntries: Array<{ role: string }> = [];
		const controller = new LiveChatEntriesController(liveEntries);
		for (const msg of messages) {
			controller.applyEvent({ type: "message_start", message: msg });
		}
		assert.equal(liveEntries.length, 6);
		const liveHead = liveEntries[0] as Extract<(typeof entries)[number], { kind: "custom" }>;
		assert.equal(liveHead.noticeGroupRole?.kind, "head");
		if (liveHead.noticeGroupRole?.kind === "head") {
			assert.equal(liveHead.noticeGroupRole.group.total, 3);
		}
	});

	test("tool calls and assistant text break notice groups in chatEntriesFromAgentMessages", () => {
		const assistantWithTool = fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" }, { id: "t1" })], {
			stopReason: "toolUse",
		});
		const messages: AgentMessage[] = [
			wakeMsg(1),
			wakeMsg(2),
			assistantWithTool,
			{
				role: "toolResult",
				toolCallId: "t1",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 7000,
			},
			wakeMsg(3),
			wakeMsg(4),
		];
		const entries = chatEntriesFromAgentMessages(messages);
		const customEntries = entries.filter((e): e is Extract<typeof e, { kind: "custom" }> => e.kind === "custom");
		assert.equal(customEntries.length, 4);
		assert.equal(customEntries[0]?.noticeGroupRole?.kind, "head");
		assert.equal(customEntries[1]?.noticeGroupRole?.kind, "hidden");
		assert.equal(customEntries[2]?.noticeGroupRole?.kind, "head");
		assert.equal(customEntries[3]?.noticeGroupRole?.kind, "hidden");
		if (customEntries[0]?.noticeGroupRole?.kind === "head" && customEntries[2]?.noticeGroupRole?.kind === "head") {
			assert.notEqual(customEntries[0].noticeGroupRole.group, customEntries[2].noticeGroupRole.group);
		}
	});

	test("embedded ChatSessionHost reveals members when expanding a bottom-row collapsed notice group", () => {
		const host = new ChatSessionHost({
			style: themedChatHostStyle(),
			editorTheme: getEditorTheme(),
			getChatRenderSettings: () => ({ toolOutputExpanded: false }),
		});
		try {
			// Fill enough history above so the collapsed group sits on the very bottom row of a 10-row viewport.
			for (let turn = 0; turn < 12; turn += 1) {
				host.applyAgentEvent({
					type: "message_start",
					message: { role: "user", content: `prompt ${turn}`, timestamp: turn + 1 },
				});
			}
			for (let i = 1; i <= 4; i += 1) {
				host.applyAgentEvent({
					type: "message_start",
					message: doneMsg(i, `emb-bottom-${i}`),
				});
			}
			const width = 100;
			const height = 10;
			const before = host.renderBody(width, height).map((line) => stripTerminalSequences(line));
			const headerY = before.findIndex((line) => line.includes("▸ 4 finished"));
			assert.equal(headerY, height - 1, `collapsed group sits on bottom row:\n${before.join("\n")}`);

			const click = host.handleBodyClick({
				type: "click",
				button: "left",
				clicks: 1,
				x: 4,
				y: headerY,
				screenX: 4,
				screenY: headerY,
				width,
				height,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.ok(click?.handled && click.whenSingleClick, "bottom-row click handled");
			click.whenSingleClick();

			const after = host.renderBody(width, height).map((line) => stripTerminalSequences(line));
			assert.ok(
				after.some((line) => line.includes("▾ 4 finished")),
				after.join("\n"),
			);
			assert.ok(
				after.some((line) => line.includes("emb-bottom-1")),
				`first member visible:\n${after.join("\n")}`,
			);
			assert.ok(
				after.some((line) => line.includes("emb-bottom-4")),
				`last member visible:\n${after.join("\n")}`,
			);
			assert.ok(!after.some((line) => /jump to bottom/.test(line)), `no jump-to-bottom pill:\n${after.join("\n")}`);

			// Second click on the visible header collapses cleanly.
			const expandedHeaderY = after.findIndex((line) => line.includes("▾ 4 finished"));
			const collapseClick = host.handleBodyClick({
				type: "click",
				button: "left",
				clicks: 1,
				x: 4,
				y: expandedHeaderY,
				screenX: 4,
				screenY: expandedHeaderY,
				width,
				height,
				shift: false,
				alt: false,
				ctrl: false,
			});
			collapseClick?.whenSingleClick?.();
			const collapsed = host.renderBody(width, height).map((line) => stripTerminalSequences(line));
			assert.ok(
				collapsed.some((line) => line.includes("▸ 4 finished")),
				collapsed.join("\n"),
			);
		} finally {
			host.dispose();
		}
	});

	test("embedded ChatSessionHost reveals members when expanding a near-bottom group while scrolled with both pinned prompt and jump-to-bottom overlays", () => {
		const host = new ChatSessionHost({
			style: themedChatHostStyle(),
			editorTheme: getEditorTheme(),
			getChatRenderSettings: () => ({ toolOutputExpanded: false }),
		});
		const width = 100;
		const height = 9;
		const render = () => host.renderBody(width, height).map((line) => stripTerminalSequences(line));
		try {
			for (let i = 1; i < 13; i += 1) {
				host.applyAgentEvent({
					type: "message_start",
					message: { role: "user", content: `Front prompt ${i}`, timestamp: i },
				});
			}
			for (let i = 1; i <= 4; i += 1) {
				host.applyAgentEvent({
					type: "message_start",
					message: doneMsg(i, `pinned-emb-member-${i}`),
				});
			}
			for (let i = 31; i < 41; i += 1) {
				host.applyAgentEvent({
					type: "message_start",
					message: { role: "user", content: `Later prompt ${i}`, timestamp: i },
				});
			}
			render();
			let before: string[] | undefined;
			for (let s = 1; s <= 60; s += 1) {
				host.scrollBodyTo(s);
				const rows = render();
				if (
					rows[0]?.includes("↑") &&
					rows[height - 2]?.includes("▸ 4 finished") &&
					rows[height - 1]?.includes("jump to bottom")
				) {
					before = rows;
					break;
				}
			}
			assert.ok(
				before,
				"scrolled host displays pinned prompt on row 0, collapsed group on row H-2, jump pill on row H-1",
			);

			const y = height - 2;
			const click = host.handleBodyClick({
				type: "click",
				button: "left",
				clicks: 1,
				x: 4,
				y,
				screenX: 4,
				screenY: y,
				width,
				height,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.ok(click?.handled && click.whenSingleClick);
			click.whenSingleClick();

			const after = render();
			assert.ok(
				after.some((line) => line.includes("▾ 4 finished")),
				after.join("\n"),
			);
			assert.ok(
				after.some((line) => line.includes("pinned-emb-member-1")),
				after.join("\n"),
			);
			assert.ok(
				after.some((line) => line.includes("pinned-emb-member-4")),
				after.join("\n"),
			);
			assert.ok(after[height - 1]?.includes("jump to bottom"), after.join("\n"));
		} finally {
			host.dispose();
		}
	});

	test("embedded ChatSessionHost keeps header under pointer when holding at first visible row does not paint a pinned prompt", () => {
		for (const height of [6, 7]) {
			const host = new ChatSessionHost({
				style: themedChatHostStyle(),
				editorTheme: getEditorTheme(),
				getChatRenderSettings: () => ({ toolOutputExpanded: false }),
			});
			const width = 100;
			const render = () => host.renderBody(width, height).map((line) => stripTerminalSequences(line));
			try {
				for (let i = 1; i < 13; i += 1) {
					host.applyAgentEvent({
						type: "message_start",
						message: { role: "user", content: `Historical prompt ${i}`, timestamp: i },
					});
				}
				for (let i = 1; i <= 4; i += 1) {
					host.applyAgentEvent({ type: "message_start", message: doneMsg(i, `no-pin-member-${i}`) });
				}
				host.applyAgentEvent({
					type: "message_start",
					message: fauxAssistantMessage([fauxText("Subsequent answer")]),
				});
				const before = render();
				const y = before.findIndex((row) => row.includes("▸ 4 finished"));
				assert.equal(y, height - 3, `height=${height} header has two rows below:\n${before.join("\n")}`);

				const click = host.handleBodyClick({
					type: "click",
					button: "left",
					clicks: 1,
					x: 4,
					y,
					screenX: 4,
					screenY: y,
					width,
					height,
					shift: false,
					alt: false,
					ctrl: false,
				});
				assert.ok(click?.handled && click.whenSingleClick);
				click.whenSingleClick();

				const after = render();
				assert.equal(
					after.findIndex((row) => row.includes("▾ 4 finished")),
					y,
					`height=${height} header stays under pointer:\n${after.join("\n")}`,
				);
				assert.ok(
					after[y + 1]?.includes("no-pin-member-1"),
					`height=${height} first member appears below header above jump pill:\n${after.join("\n")}`,
				);
			} finally {
				host.dispose();
			}
		}
	});

	test("embedded ChatSessionHost pin prediction does not overwrite the painted click hit-map before repaint", () => {
		const host = new ChatSessionHost({
			style: themedChatHostStyle(),
			editorTheme: getEditorTheme(),
			getChatRenderSettings: () => ({ toolOutputExpanded: false }),
		});
		const width = 100;
		const height = 9;
		const render = () => host.renderBody(width, height).map((line) => stripTerminalSequences(line));
		const clickAt = (y: number) =>
			host.handleBodyClick({
				type: "click",
				button: "left",
				clicks: 1,
				x: 4,
				y,
				screenX: 4,
				screenY: y,
				width,
				height,
				shift: false,
				alt: false,
				ctrl: false,
			});
		try {
			for (let i = 1; i <= 12; i += 1) {
				host.applyAgentEvent({
					type: "message_start",
					message: { role: "user", content: `History prompt ${i}`, timestamp: i },
				});
			}
			for (let i = 1; i <= 4; i += 1) {
				host.applyAgentEvent({ type: "message_start", message: doneMsg(i, `hitmap-member-${i}`) });
			}
			host.applyAgentEvent({
				type: "message_start",
				message: fauxAssistantMessage([fauxText("Subsequent answer")]),
			});
			const before = render();
			const groupY = before.findIndex((row) => row.includes("▸ 4 finished"));
			const answerY = before.findIndex((row) => row.includes("Subsequent answer"));
			assert.equal(groupY, height - 3, before.join("\n"));
			assert.equal(answerY, height - 1, before.join("\n"));
			assert.equal(clickAt(answerY), undefined, "assistant row is not clickable before expand");

			const expand = clickAt(groupY);
			assert.ok(expand?.handled && expand.whenSingleClick);
			expand.whenSingleClick();

			// Before the next frame paints, the painted hit-map still reflects the frame on screen:
			// clicking the old assistant row must NOT target an unpainted group member.
			assert.equal(clickAt(answerY), undefined, "painted hit-map stays intact until repaint");
		} finally {
			host.dispose();
		}
	});
});
