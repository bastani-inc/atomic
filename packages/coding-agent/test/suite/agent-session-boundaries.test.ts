import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTECTED_RECONCILIATION_CUSTOM_TYPE } from "../../src/core/agent-session-persistent-custom-messages.js";
import type { VerbatimCompactionDetails } from "../../src/core/compaction/index.ts";
import { SessionManager } from "../../src/core/session-manager.js";
import type { ExtensionFactory } from "../../src/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const PERSISTENCE_ERROR =
	/^<session> message_end: could not persist the (\w+) message: Session conflict: \S+, expected \d+, actual \d+$/;

/** A session saved to a real JSONL file, with the reported extension errors (#4226). */
async function createSavedSession(options: Parameters<typeof createHarness>[0] = {}) {
	const sessionDir = mkdtempSync(join(tmpdir(), "atomic-4226-"));
	const sessionManager = await SessionManager.create(sessionDir, sessionDir);
	const harness = await createHarness({ ...options, sessionManager });
	const errors: string[] = [];
	await harness.session.bindExtensions({
		shutdownHandler: () => {},
		onError: (error) => errors.push(`${error.extensionPath} ${error.event}: ${error.error}`),
	});
	return {
		harness,
		errors,
		/** Roles of the messages reported as unsaved; undefined marks any other error. */
		unsavedRoles: () => errors.map((error) => PERSISTENCE_ERROR.exec(error)?.[1]),
		/**
		 * Append to the session file as a second writer: the session's next append fails with a conflict, once; later
		 * appends go on after the second writer's entry (#4970).
		 */
		writeAsSecondWriter: async () => {
			const other = await SessionManager.open(sessionManager.getSessionFile()!, sessionDir);
			await other.appendCustomEntry("other-writer", {});
		},
		cleanup: async () => {
			try {
				await harness.cleanup();
			} finally {
				rmSync(sessionDir, { recursive: true, force: true });
			}
		},
	};
}

/** Fails instead of hanging the suite when `promise` never settles. */
async function settlesWithin<T>(promise: Promise<T>, ms = 5_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

function noopTool(run: () => Promise<void> = async () => {}): AgentTool {
	return {
		name: "noop",
		label: "Noop",
		description: "Noop",
		parameters: Type.Object({}),
		execute: async () => {
			await run();
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	};
}

const verbatimDetails: VerbatimCompactionDetails = {
	strategy: "verbatim-lines",
	promptVersion: 3,
	parameters: { compression_ratio: 0.5, preserve_recent: 2, query: "test" },
	stats: {
		linesBefore: 2,
		linesDeleted: 1,
		linesKept: 1,
		rangeCount: 1,
		tokensBefore: 100,
		tokensAfter: 50,
		percentReduction: 50,
	},
	rung: "planned",
};

describe("AgentSession actionable boundaries", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("commits a retain-none turn_end compaction and explicitly continues once", async () => {
		let handled = false;
		const observedIds: string[] = [];
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", (event) => {
						observedIds.push(event.messageEntryId);
						if (handled) return;
						handled = true;
						return {
							entries: [{ type: "compaction", summary: "[User]: exact handoff", firstKeptEntryId: null }],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("discarded response"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("continued from handoff");
			},
		]);

		await harness.session.prompt("discarded prompt");

		const compaction = harness.sessionManager.getEntries().find((entry) => entry.type === "compaction");
		expect(compaction).toMatchObject({
			type: "compaction",
			summary: "[User]: exact handoff",
			firstKeptEntryId: null,
			fromHook: true,
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("exact handoff");
		expect(requests[0]).not.toContain("discarded prompt");
		expect(requests[0]).not.toContain("discarded response");
		expect(observedIds).toHaveLength(2);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	});

	it.each(["steering", "follow-up", "both"] as const)(
		"preserves %s queue scheduling around a turn_end handoff",
		async (queueKind) => {
			let handled = false;
			const requests: string[] = [];
			const harness = await createHarness({
				extensionFactories: [
					(atomic) => {
						atomic.on("turn_end", () => {
							if (handled) return;
							handled = true;
							if (queueKind === "steering" || queueKind === "both") {
								atomic.sendUserMessage("queued steering", { deliverAs: "steer" });
							}
							if (queueKind === "follow-up" || queueKind === "both") {
								atomic.sendUserMessage("queued follow-up", { deliverAs: "followUp" });
							}
							return {
								entries: [{ type: "compaction", summary: "[User]: exact handoff", firstKeptEntryId: null }],
								continue: true,
							};
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("first"),
				(context) => {
					requests.push(JSON.stringify(context.messages));
					return fauxAssistantMessage("second");
				},
				(context) => {
					requests.push(JSON.stringify(context.messages));
					return fauxAssistantMessage("third");
				},
			]);

			await harness.session.prompt("start");

			expect(requests[0]).toContain("exact handoff");
			if (queueKind === "steering") {
				expect(harness.faux.state.callCount).toBe(2);
				expect(requests[0]).toContain("queued steering");
				expect(requests[0]).not.toContain("queued follow-up");
			} else if (queueKind === "follow-up") {
				expect(harness.faux.state.callCount).toBe(2);
				expect(requests[0]).toContain("queued follow-up");
			} else {
				expect(harness.faux.state.callCount).toBe(3);
				expect(requests[0]).toContain("queued steering");
				expect(requests[0]).not.toContain("queued follow-up");
				expect(requests[1]).toContain("queued follow-up");
			}
		},
	);

	/** How often one prompt projects the session, with `quiet` turn_end handlers that read nothing and `readers` that read the preview. */
	async function projectionsForOnePrompt(
		quiet: number,
		readers: number,
	): Promise<{ projections: number; seen: string[] }> {
		const seen: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				...Array.from(
					{ length: quiet },
					(): ExtensionFactory => (atomic) => {
						atomic.on("turn_end", () => undefined);
					},
				),
				...Array.from(
					{ length: readers },
					(): ExtensionFactory => (atomic) => {
						atomic.on("turn_end", (event) => {
							const first = event.context;
							const again = event.context;
							seen.push(`${first.llmMessages.at(-1)?.role} ${first === again}`);
						});
					},
				),
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);
		const manager = harness.session.sessionManager;
		const projections = vi.spyOn(manager, "buildSessionProjection");
		// A preview read later projects the branch it kept, through the projection the manager handed out.
		const deferProjection = manager.deferBranchProjection.bind(manager);
		let deferredProjections = 0;
		vi.spyOn(manager, "deferBranchProjection").mockImplementation(() => {
			const project = deferProjection();
			return () => {
				deferredProjections++;
				return project();
			};
		});
		await harness.session.prompt("start");
		return { projections: projections.mock.calls.length + deferredProjections, seen };
	}

	it("projects the session for a turn_end preview only when a handler reads it, once per reading handler", async () => {
		const one = await projectionsForOnePrompt(1, 0);
		const three = await projectionsForOnePrompt(3, 0);
		const reading = await projectionsForOnePrompt(3, 1);

		expect(three.projections).toBe(one.projections);
		expect(reading.projections).toBe(three.projections + 1);
		expect(reading.seen).toEqual(["assistant true"]);
	});

	it("shows a handler the preview its turn_end started with, also when it first reads it later", async () => {
		const reads: string[] = [];
		let kept: { readonly context: { readonly llmMessages: readonly unknown[] } } | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", async (event) => {
						if (kept !== undefined) return;
						kept = event;
						await harness.session.followUp("FOLLOW-UP-MARKER");
						reads.push(
							`${event.context.pendingMessages.length} pending, canContinue ${event.context.canContinue}`,
						);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("FIRST-REPLY"), fauxAssistantMessage("SECOND-REPLY")]);

		await harness.session.prompt("start");

		expect(reads).toEqual(["0 pending, canContinue false"]);
		expect(harness.eventsOfType("turn_end")).toHaveLength(2);
		const keptText = JSON.stringify(kept?.context.llmMessages);
		expect(keptText).toContain("FIRST-REPLY");
		expect(keptText).not.toContain("FOLLOW-UP-MARKER");
		expect(keptText).not.toContain("SECOND-REPLY");
	});

	it("shows a kept turn_end event's preview as its turn ended, when first read after a compaction retired that turn", async () => {
		let kept: { readonly context: { readonly llmMessages: readonly unknown[] } } | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", (event) => {
						if (kept === undefined) {
							kept = event;
							return;
						}
						return {
							entries: [{ type: "compaction", summary: "[User]: handoff", firstKeptEntryId: null }],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("FIRST-REPLY"), fauxAssistantMessage("SECOND-REPLY")]);

		await harness.session.prompt("FIRST-PROMPT");
		await harness.session.prompt("SECOND-PROMPT");

		expect(JSON.stringify(harness.sessionManager.getEntries())).not.toContain("FIRST-REPLY");
		const keptText = JSON.stringify(kept?.context.llmMessages);
		expect(keptText).toContain("FIRST-PROMPT");
		expect(keptText).toContain("FIRST-REPLY");
		expect(keptText).not.toContain("SECOND-PROMPT");
	});

	it("lets a turn_end handler assign its event's context, as an ordinary property", async () => {
		const reads: number[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", (event) => {
						event.context = { ...event.context, llmMessages: [] };
						reads.push(event.context.llmMessages.length);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("start");

		expect(reads).toEqual([0]);
	});

	it("refreshes canonical context before publishing boundary entry notifications", async () => {
		let handled = false;
		const snapshots: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", () => {
						if (handled) return;
						handled = true;
						return {
							entries: [
								{ type: "custom", customType: "metadata", data: true },
								{
									type: "custom_message",
									customType: "visible-context",
									content: "committed context",
									display: true,
								},
							],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "entry_appended") snapshots.push(JSON.stringify(harness.session.messages));
		});
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("start");

		expect(snapshots).toHaveLength(2);
		expect(snapshots.every((snapshot) => snapshot.includes("committed context"))).toBe(true);
	});

	it("waits for queued session events before each provider request so message_end replacements reach the canonical context", async () => {
		const gate = deferred();
		let gated = true;
		let requestedWhileGated = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("agent_start", async () => {
						await gate.promise;
					});
					atomic.on("message_end", (event) => {
						if (event.message.role !== "user") return;
						return { message: { ...event.message, content: [{ type: "text", text: "rewritten prompt" }] } };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requestedWhileGated = gated;
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("done");
			},
		]);

		const run = harness.session.prompt("original prompt");
		await new Promise((resolve) => setTimeout(resolve, 25));
		// The user message_end handler is queued behind the blocked agent_start handler, so its
		// replacement is not persisted yet; the canonical request must wait rather than race ahead.
		expect(requests).toHaveLength(0);
		gated = false;
		gate.resolve();
		await run;

		expect(requestedWhileGated).toBe(false);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("rewritten prompt");
		expect(requests[0]).not.toContain("original prompt");
	});

	it("omits boundary-edited entries from the next request", async () => {
		let handled = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", (event) => {
						if (handled) return;
						handled = true;
						atomic.sendUserMessage("queued follow-up", { deliverAs: "followUp" });
						return {
							entries: [
								{
									type: "context_edit",
									targetId: event.messageEntryId,
									replacement: { content: "replaced assistant text" },
								},
							],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("original assistant text"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("start");

		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("replaced assistant text");
		expect(requests[0]).not.toContain("original assistant text");
		// Raw history keeps the original attempt.
		expect(
			harness.sessionManager
				.getEntries()
				.some((entry) => entry.type === "message" && getMessageText(entry.message) === "original assistant text"),
		).toBe(true);
	});

	it("continues from an agent_before_settle custom message before final settlement", async () => {
		let requested = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("agent_before_settle", () => {
						if (requested) return;
						requested = true;
						return {
							entries: [
								{
									type: "custom_message",
									customType: "test-continuation",
									content: "continue now",
									display: false,
								},
							],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("start");

		expect(requests[0]).toContain("continue now");
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: "test-continuation", display: false }),
		);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	});

	it("keeps a pre-settlement follow-up deferred until the explicit continuation would stop", async () => {
		let handled = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("agent_before_settle", () => {
						if (handled) return;
						handled = true;
						atomic.sendUserMessage("queued follow-up", { deliverAs: "followUp" });
						return {
							entries: [
								{
									type: "custom_message",
									customType: "boundary",
									content: "boundary context",
									display: false,
								},
							],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("follow-up response");
			},
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(3);
		expect(requests[0]).toContain("boundary context");
		expect(requests[0]).not.toContain("queued follow-up");
		expect(requests[1]).toContain("queued follow-up");
	});

	it("defers runs started by agent_settled handlers until every settled handler completes", async () => {
		let triggered = false;
		const lifecycle: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("agent_start", () => {
						lifecycle.push("start");
					});
					atomic.on("agent_settled", (_event, ctx) => {
						lifecycle.push(`settled-first:${ctx.isIdle()}`);
						if (triggered) return;
						triggered = true;
						atomic.sendMessage(
							{ customType: "settled-trigger", content: "start later", display: false },
							{ triggerTurn: true },
						);
					});
					atomic.on("agent_settled", (_event, ctx) => {
						lifecycle.push(`settled-second:${ctx.isIdle()}`);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

		await harness.session.prompt("start");

		expect(lifecycle).toEqual([
			"start",
			"settled-first:true",
			"settled-second:true",
			"start",
			"settled-first:true",
			"settled-second:true",
		]);
	});

	it("does not let an invalid explicit continuation suppress natural tool continuation", async () => {
		const tool: AgentTool = {
			name: "noop",
			label: "Noop",
			description: "Noop",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }], details: {} }),
		};
		const harness = await createHarness({
			tools: [tool],
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", (event, ctx) => {
						const user = [...ctx.sessionManager.getBranch()]
							.reverse()
							.find((entry) => entry.type === "message" && entry.message.role === "user");
						if (!user) throw new Error("missing user entry");
						return {
							entries: [user.id, event.messageEntryId, ...event.toolResultEntryIds].map((targetId) => ({
								type: "context_edit" as const,
								targetId,
								replacement: null,
							})),
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("must not run"),
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(2);
	});

	it("dispatches actionable turn_end for synthetic run failures", async () => {
		let turnEnds = 0;
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", (event) => {
						turnEnds++;
						expect(event.outcome).toBe("error");
						return { entries: [{ type: "custom", customType: "failure-boundary", data: true }] };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.agent.prepareRequest = () => {
			throw new Error("request preparation failed");
		};

		await harness.session.prompt("start");

		expect(turnEnds).toBe(1);
		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom", customType: "failure-boundary" }),
		);
	});

	it("stops a prompt whose message cannot be saved and names why, instead of an unresolved turn_end entry (#4226)", async () => {
		const saved = await createSavedSession({
			tools: [noopTool()],
			extensionFactories: [(atomic) => atomic.on("turn_end", () => {})],
		});
		try {
			saved.harness.setResponses([
				fauxAssistantMessage("first reply"),
				fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("second reply"),
			]);
			await saved.harness.session.prompt("first");
			await saved.writeAsSecondWriter();

			await settlesWithin(saved.harness.session.prompt("second"));

			// The prompt's own message is the first append that fails, so the run stops before its provider request.
			assert.deepEqual(saved.unsavedRoles(), ["user"]);
			assert.equal(saved.harness.faux.state.callCount, 1);
			// No synthetic failure reply follows the unsaved message.
			assert.equal(getMessageText(saved.harness.session.messages.at(-1)), "second");
			// A context refresh shows the saved transcript; the unsaved message is not appended after it.
			saved.harness.session.refreshContext();
			assert.equal(getMessageText(saved.harness.session.messages.at(-1)), "first reply");
		} finally {
			await saved.cleanup();
		}
	});

	it("settles prompt() with the save error when a retryable provider error cannot be saved (#4226)", async () => {
		const saved = await createSavedSession({ settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } } });
		try {
			saved.harness.setResponses([
				async () => {
					await saved.writeAsSecondWriter();
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
				},
				fauxAssistantMessage("must not run"),
			]);

			await settlesWithin(saved.harness.session.prompt("start"));

			assert.deepEqual(saved.unsavedRoles(), ["assistant"]);
			// Nothing is retried on top of the unsaved transcript.
			assert.equal(saved.harness.faux.state.callCount, 1);
			assert.equal(saved.harness.eventsOfType("auto_retry_start").length, 0);
		} finally {
			await saved.cleanup();
		}
	});

	it("settles without running the tool when a tool_call extension is active and the tool call cannot be saved (#4226)", async () => {
		let executed = 0;
		const saved = await createSavedSession({
			tools: [
				noopTool(async () => {
					executed++;
				}),
			],
			extensionFactories: [(atomic) => atomic.on("tool_call", () => {})],
		});
		try {
			saved.harness.setResponses([
				async () => {
					await saved.writeAsSecondWriter();
					return fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" });
				},
				fauxAssistantMessage("must not run"),
			]);

			await settlesWithin(saved.harness.session.prompt("start"));

			assert.deepEqual(saved.unsavedRoles(), ["assistant"]);
			assert.equal(executed, 0);
			assert.equal(saved.harness.faux.state.callCount, 1);
		} finally {
			await saved.cleanup();
		}
	});

	it("settles without running the tool when no tool_call extension is active and the tool call cannot be saved (#4226)", async () => {
		let executed = 0;
		const saved = await createSavedSession({
			tools: [
				noopTool(async () => {
					executed++;
				}),
			],
		});
		try {
			saved.harness.setResponses([
				async () => {
					await saved.writeAsSecondWriter();
					return fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" });
				},
				fauxAssistantMessage("must not run"),
			]);

			await settlesWithin(saved.harness.session.prompt("start"));

			assert.deepEqual(saved.unsavedRoles(), ["assistant"]);
			assert.equal(executed, 0);
			assert.equal(saved.harness.faux.state.callCount, 1);
		} finally {
			await saved.cleanup();
		}
	});

	/** The store refuses the next assistant message once, as a busy shared database does, then accepts writes again. */
	function refuseNextAssistantMessageOnce(manager: SessionManager): void {
		const append = manager.appendMessage.bind(manager);
		let refused = false;
		manager.appendMessage = async (message) => {
			if (!refused && message.role === "assistant") {
				refused = true;
				throw new Error("SQLITE_BUSY: database is locked");
			}
			return append(message);
		};
	}

	const savedRoles = (manager: SessionManager): string[] =>
		manager
			.buildSessionProjection()
			.messages.filter((message) => message.role !== "system")
			.map((message) => message.role);

	it("does not save the result of a call whose message could not be saved, so no result comes before its call (#4309)", async () => {
		let executed = 0;
		const saved = await createSavedSession({
			tools: [
				noopTool(async () => {
					executed++;
				}),
			],
		});
		try {
			refuseNextAssistantMessageOnce(saved.harness.sessionManager);
			saved.harness.setResponses([
				fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("must not run"),
			]);

			await settlesWithin(saved.harness.session.prompt("start"));

			assert.equal(executed, 0);
			assert.deepEqual(savedRoles(saved.harness.sessionManager), ["user"]);
		} finally {
			await saved.cleanup();
		}
	});

	it("saves none of the blocked results of a turn with several calls and some text when its message could not be saved (#4309)", async () => {
		const saved = await createSavedSession({ tools: [noopTool()] });
		try {
			refuseNextAssistantMessageOnce(saved.harness.sessionManager);
			saved.harness.setResponses([
				fauxAssistantMessage(
					[
						fauxText("running both checks"),
						fauxToolCall("noop", {}, { id: "a" }),
						fauxToolCall("noop", {}, { id: "b" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("must not run"),
			]);

			await settlesWithin(saved.harness.session.prompt("start"));

			assert.deepEqual(savedRoles(saved.harness.sessionManager), ["user"]);
		} finally {
			await saved.cleanup();
		}
	});

	it("saves the results of a call whose message was saved, even after another message of the session could not be (#4309)", async () => {
		const saved = await createSavedSession({ tools: [noopTool()] });
		try {
			refuseNextAssistantMessageOnce(saved.harness.sessionManager);
			saved.harness.setResponses([
				fauxAssistantMessage("a reply that is lost"),
				fauxAssistantMessage("what comes next"),
			]);
			await settlesWithin(saved.harness.session.prompt("first"));

			saved.harness.setResponses([
				fauxAssistantMessage(fauxToolCall("noop", {}, { id: "later" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await settlesWithin(saved.harness.session.prompt("second"));

			assert.deepEqual(savedRoles(saved.harness.sessionManager), [
				"user",
				"user",
				"assistant",
				"toolResult",
				"assistant",
			]);
		} finally {
			await saved.cleanup();
		}
	});

	it("a run the session did not start through prompt() begins clean after a message could not be saved (#4226)", async () => {
		const saved = await createSavedSession();
		try {
			refuseNextAssistantMessageOnce(saved.harness.sessionManager);
			saved.harness.setResponses([
				fauxAssistantMessage("a reply that is lost"),
				fauxAssistantMessage("a reply that is kept"),
			]);
			await settlesWithin(saved.harness.session.prompt("first"));
			assert.deepEqual(savedRoles(saved.harness.sessionManager), ["user"]);

			await settlesWithin(saved.harness.session.agent.prompt("second"));

			assert.deepEqual(savedRoles(saved.harness.sessionManager), ["user", "user", "assistant"]);
			assert.equal(getMessageText(saved.harness.session.messages.at(-1)), "a reply that is kept");
		} finally {
			await saved.cleanup();
		}
	});

	it("stops a tool loop whose tool result cannot be saved before the next provider request (#4226)", async () => {
		const saved = await createSavedSession({
			tools: [
				noopTool(async () => {
					// Write once this turn's tool call is saved, so the tool result is the first append that fails.
					await vi.waitFor(() =>
						assert.ok(
							saved.harness.sessionManager
								.getEntries()
								.some((entry) => entry.type === "message" && entry.message.role === "assistant"),
						),
					);
					await saved.writeAsSecondWriter();
				}),
			],
		});
		try {
			saved.harness.setResponses([
				fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("must not run"),
			]);

			await settlesWithin(saved.harness.session.prompt("start"));

			assert.deepEqual(saved.unsavedRoles(), ["toolResult"]);
			assert.equal(saved.harness.faux.state.callCount, 1);
			// The run ends on the unsaved tool result; no synthetic failure reply follows it.
			assert.equal(saved.harness.session.messages.at(-1)?.role, "toolResult");
		} finally {
			await saved.cleanup();
		}
	});

	// A custom message saved outside its own message_end append stops the run like any other unsaved message.
	describe.each([
		{ continuation: "a terminal response", continueAtBoundary: false },
		{ continuation: "an explicit boundary continuation", continueAtBoundary: true },
	])("a custom message that cannot be saved, after $continuation (#4254)", ({ continueAtBoundary }) => {
		const NOTICE = "late-notice";

		/**
		 * A saved session whose second writer appends at `writeAt`, after the first reply is saved, so that the custom
		 * message's save is the run's first failed append. Its first turn_end boundary asks to continue when the case
		 * says so. `saveAttempts` counts the session's appends of a custom type.
		 */
		async function createCustomMessageSession(writeAt: "turn_end" | "hidden turn") {
			let written = false;
			let continued = false;
			const writeOnce = async () => {
				if (written) return;
				written = true;
				await saved.writeAsSecondWriter();
			};
			const saved = await createSavedSession({
				extensionFactories: [
					(atomic) => {
						atomic.on("turn_end", async () => {
							if (writeAt === "turn_end") await writeOnce();
							if (!continueAtBoundary || continued) return;
							continued = true;
							return { continue: true };
						});
						// Extensions see the hidden turn's message_end just before it is saved.
						atomic.on("message_end", async ({ message }) => {
							if (message.role === "custom" && message.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE) {
								if (writeAt === "hidden turn") await writeOnce();
							}
						});
					},
				],
			});
			const sessionManager = saved.harness.sessionManager;
			const append = sessionManager.appendCustomMessageEntry.bind(sessionManager);
			const attempts = new Map<string, number>();
			sessionManager.appendCustomMessageEntry = (customType, ...rest) => {
				attempts.set(customType, (attempts.get(customType) ?? 0) + 1);
				return append(customType, ...rest);
			};
			return { ...saved, saveAttempts: (customType: string) => attempts.get(customType) ?? 0 };
		}

		/** Sends the custom message while the first reply streams; prompt() must resolve. */
		async function promptWithCustomMessage(
			saved: Awaited<ReturnType<typeof createCustomMessageSession>>,
			options: { triggerTurn: boolean; persistWhenStreaming?: boolean },
		): Promise<void> {
			const session = saved.harness.session;
			saved.harness.setResponses([
				async () => {
					await session.sendCustomMessage(
						{ customType: NOTICE, content: "the background work finished", display: true },
						options,
					);
					return fauxAssistantMessage("first reply");
				},
				fauxAssistantMessage("must not run"),
			]);
			await settlesWithin(session.prompt("start"));
		}

		it("stops the run when the hidden turn of a protected custom message cannot be saved", async () => {
			const saved = await createCustomMessageSession("hidden turn");
			try {
				await promptWithCustomMessage(saved, { triggerTurn: true, persistWhenStreaming: true });

				assert.deepEqual(saved.unsavedRoles(), ["custom"]);
				assert.equal(saved.harness.faux.state.callCount, 1);
				assert.equal(saved.saveAttempts(PROTECTED_RECONCILIATION_CUSTOM_TYPE), 1, "the run retries no write");

				// #3105: disposal tries the hidden turn once more. The second writer's entry stopped this run, so the
				// session refuses that write rather than saving it after that entry (#5135).
				await settlesWithin(saved.harness.session.dispose());
				assert.equal(saved.saveAttempts(PROTECTED_RECONCILIATION_CUSTOM_TYPE), 2);
				assert.deepEqual(saved.unsavedRoles(), ["custom"], "disposal reports no second error");
				// The card was saved before the second writer's entry and stays pending for the session that reopens.
				const reopened = await SessionManager.open(
					saved.harness.sessionManager.getSessionFile()!,
					saved.harness.sessionManager.getSessionDir(),
				);
				assert.deepEqual(
					reopened
						.getEntries()
						.flatMap((entry) =>
							entry.type === "custom_message" || entry.type === "custom" ? [entry.customType] : [],
						),
					[NOTICE, "other-writer"],
				);
			} finally {
				await saved.cleanup().catch(() => {});
			}
		});

		it("stops the run when a buffered custom message cannot be saved", async () => {
			const saved = await createCustomMessageSession("turn_end");
			try {
				await promptWithCustomMessage(saved, { triggerTurn: false });

				assert.deepEqual(saved.unsavedRoles(), ["custom"]);
				assert.equal(saved.harness.faux.state.callCount, 1);
				assert.equal(saved.saveAttempts(NOTICE), 1, "settlement does not save it again");
				await settlesWithin(saved.harness.session.dispose());
				assert.deepEqual(saved.unsavedRoles(), ["custom"]);
			} finally {
				await saved.cleanup();
			}
		});
	});

	it("still fails the turn when a session listener throws on the final assistant message_end (#4226)", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let thrown = false;
		harness.session.subscribe((event) => {
			if (event.type !== "message_end" || event.message.role !== "assistant" || thrown) return;
			thrown = true;
			throw new Error("listener failed on the final reply");
		});
		harness.setResponses([fauxAssistantMessage("final reply")]);

		await harness.session.prompt("hello");

		const last = harness.session.messages.at(-1);
		assert.ok(last?.role === "assistant");
		assert.equal(last.stopReason, "error");
		assert.match(last.errorMessage ?? "", /listener failed on the final reply/);
	});

	it("does not compact from usage belonging to a boundary-omitted assistant", async () => {
		// The session's own estimate is its built-in system prompt and tools, about 8,400 tokens on Linux, several
		// hundred more on Windows, and more with every tool description added. The omitted assistant's usage is sized
		// far past it, so only that usage can reach the compaction threshold or the bound below.
		const contextWindow = 100_000;
		const reserveTokens = 300;
		const omittedInput = contextWindow - reserveTokens;
		let handled = false;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens } },
			extensionFactories: [
				(atomic) => {
					atomic.on("message_end", (event) => {
						if (event.message.role !== "assistant") return;
						return {
							message: {
								...event.message,
								usage: {
									...event.message.usage,
									input: omittedInput,
									output: 1,
									totalTokens: omittedInput + 1,
								},
							},
						};
					});
					atomic.on("turn_end", (event) => {
						if (handled) return;
						handled = true;
						return {
							entries: [{ type: "context_edit", targetId: event.messageEntryId, replacement: null }],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("short response")]);

		await harness.session.prompt("small prompt");

		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		// The omitted assistant's usage, past the compaction threshold, no longer drives the estimate.
		expect(harness.session.getContextUsage()?.tokens).toBeLessThan(contextWindow / 2);
	});

	it("does not trigger successful-response overflow from usage captured before a boundary edit", async () => {
		let handled = false;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 50_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 0 } },
			extensionFactories: [
				(atomic) => {
					atomic.on("message_end", (event) => {
						if (event.message.role !== "assistant") return;
						return {
							message: {
								...event.message,
								usage: { ...event.message.usage, input: 51_000, output: 1, totalTokens: 51_001 },
							},
						};
					});
					atomic.on("turn_end", (_event, ctx) => {
						if (handled) return;
						handled = true;
						const user = [...ctx.sessionManager.getBranch()]
							.reverse()
							.find((entry) => entry.type === "message" && entry.message.role === "user");
						if (!user) throw new Error("missing user entry");
						return { entries: [{ type: "context_edit", targetId: user.id, replacement: null }] };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("large input that is later omitted");

		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.session.getContextUsage()?.tokens).toBeLessThan(50_000);
	});

	it("does not trigger threshold compaction from post-edit usage captured before a later compaction", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 0 } },
		});
		harnesses.push(harness);
		const userId = await harness.sessionManager.appendMessage({
			role: "user",
			content: "small input",
			timestamp: Date.now() - 3,
		});
		await harness.sessionManager.appendContextEdit(userId, { content: "edited input" });
		const response = fauxAssistantMessage("answer", { timestamp: Date.now() - 2 });
		response.usage = { ...response.usage, input: 50_000, output: 1, totalTokens: 50_001 };
		await harness.sessionManager.appendMessage(response);
		await harness.sessionManager.appendCompaction("[User]: small summary", userId, 50_001, verbatimDetails);
		harness.session.refreshContext();
		const runAutoCompaction = vi.spyOn(
			harness.session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			},
			"_runAutoCompaction",
		);
		const checkCompaction = (
			harness.session as unknown as {
				_checkCompaction: (message: ReturnType<typeof fauxAssistantMessage>) => Promise<void>;
			}
		)._checkCompaction.bind(harness.session);
		const error = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "invalid_api_key",
			timestamp: Date.now() + 1_000,
		});

		await checkCompaction(error);

		expect(runAutoCompaction).not.toHaveBeenCalled();
	});

	it("does not treat retained pre-compaction assistant usage as post-compaction usage", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const retained = fauxAssistantMessage("retained");
		retained.usage = { ...retained.usage, input: 10_000, totalTokens: 10_001 };
		const retainedId = await harness.sessionManager.appendMessage(retained);
		await harness.sessionManager.appendCompaction("[User]: summary", retainedId, 10_001, verbatimDetails);
		harness.session.refreshContext();

		expect(harness.session.getContextUsage()?.tokens).toBeNull();
	});

	it("persists custom context sent during pre-settlement before continuing", async () => {
		let handled = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("agent_before_settle", () => {
						if (handled) return;
						handled = true;
						atomic.sendMessage(
							{ customType: "pending-boundary", content: "persist before continue", display: false },
							{ triggerTurn: false },
						);
						return { continue: true };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(2);
		expect(requests[0]).toContain("persist before continue");
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: "pending-boundary" }),
		);
	});

	it("does not consume queued input when pre-settlement drafts leave system-only context", async () => {
		let handled = false;
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("agent_before_settle", (_event, ctx) => {
						if (handled) return;
						handled = true;
						atomic.sendUserMessage("still queued", { deliverAs: "followUp" });
						const targets = ctx.sessionManager
							.getBranch()
							.flatMap((entry) =>
								entry.type === "message" &&
								(entry.message.role === "user" ||
									entry.message.role === "assistant" ||
									entry.message.role === "toolResult")
									? [entry.id]
									: [],
							);
						return {
							entries: targets.map((targetId) => ({
								type: "context_edit" as const,
								targetId,
								replacement: null,
							})),
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("must not run")]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.pendingMessageCount).toBe(1);
	});

	it("commits pre-settlement drafts but suppresses continuation when aborted during the hook", async () => {
		const started = deferred();
		const release = deferred();
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("agent_before_settle", async () => {
						started.resolve();
						await release.promise;
						return {
							entries: [{ type: "custom", customType: "committed-after-abort", data: true }],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("must not run")]);

		const prompt = harness.session.prompt("start");
		await started.promise;
		const abort = harness.session.abort();
		release.resolve();
		await Promise.all([prompt, abort]);

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom", customType: "committed-after-abort", data: true }),
		);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	});
});

describe("durable recovery omissions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("omits a retried provider error from model context while keeping it in raw history", async () => {
		const requests: string[] = [];
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("failed attempt", { stopReason: "error", errorMessage: "overloaded_error" }),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("retry recovered");
			},
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(2);
		expect(requests[0]).not.toContain("failed attempt");
		const entries = harness.sessionManager.getEntries();
		const failed = entries.find(
			(entry) =>
				entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error",
		);
		expect(failed).toBeDefined();
		expect(entries).toContainEqual(
			expect.objectContaining({ type: "context_edit", targetId: failed?.id, replacement: null }),
		);
		expect(
			harness.sessionManager
				.buildSessionProjection()
				.messages.some((message) => getMessageText(message) === "failed attempt"),
		).toBe(false);
		expect(harness.session.getLastAssistantText()).toBe("retry recovered");
	});

	it("finishes retry bookkeeping when a retry receives a nonretryable error", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_end")).toContainEqual(
			expect.objectContaining({ success: false, attempt: 1, finalError: "invalid_api_key" }),
		);
	});

	it("keeps follow-up work behind an automatic error retry", async () => {
		let queued = false;
		const requests: string[] = [];
		const lifecycle: string[] = [];
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
			extensionFactories: [
				(atomic) => {
					atomic.on("turn_end", (event) => {
						if (queued || event.outcome !== "error") return;
						queued = true;
						atomic.sendUserMessage("queued follow-up", { deliverAs: "followUp" });
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "agent_end" || event.type === "auto_retry_start") lifecycle.push(event.type);
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("retry recovered");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("follow-up completed");
			},
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(3);
		expect(requests[0]).not.toContain("queued follow-up");
		expect(requests[1]).toContain("queued follow-up");
		expect(lifecycle.slice(0, 2)).toEqual(["agent_end", "auto_retry_start"]);
	});

	it("marks the exhausted retry run as final", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		]);

		await harness.session.prompt("start");

		expect(harness.eventsOfType("agent_end")).toHaveLength(2);
		expect(harness.eventsOfType("auto_retry_end")).toContainEqual(
			expect.objectContaining({ success: false, attempt: 1 }),
		);
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("resumes an admitted queued message after an interrupted empty reply through a durable omission", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const userId = await harness.sessionManager.appendMessage({
			role: "user",
			content: "admitted queued message",
			timestamp: Date.now() - 2,
		});
		const abortedId = await harness.sessionManager.appendMessage(
			fauxAssistantMessage("", { stopReason: "aborted", timestamp: Date.now() - 1 }),
		);
		harness.session.refreshContext();

		await harness.sessionManager.appendContextEdit(abortedId, null);
		harness.session.refreshContext();

		expect(harness.session.messages.map((message) => message.role)).toEqual(["user"]);
		expect(harness.sessionManager.getBranch().map((entry) => entry.id)).toContain(userId);
		expect(harness.sessionManager.getEntry(abortedId)).toBeDefined();
	});
});

describe("tool calls with an empty id", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("sends the real result of an empty-id tool call on every later request (#5056)", async () => {
		const requests: string[] = [];
		const harness = await createHarness({ tools: [noopTool()] });
		harnesses.push(harness);
		const record = (reply: string) => (context: { messages: unknown[] }) => {
			requests.push(JSON.stringify(context.messages));
			return fauxAssistantMessage(reply);
		};
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("noop", {}, { id: "" }), { stopReason: "toolUse" }),
			record("listed"),
			record("next answered"),
			record("later answered"),
		]);

		await harness.session.prompt("list files");
		await harness.session.prompt("next");
		await harness.session.prompt("later");

		expect(requests).toHaveLength(3);
		for (const request of requests) {
			expect(request).toContain('"text":"done"');
			expect(request).not.toContain("Tool execution was interrupted");
		}
	});
});
