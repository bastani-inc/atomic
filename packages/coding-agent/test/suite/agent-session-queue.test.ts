import assert from "node:assert/strict";
import type { ExtensionAPI } from "@bastani/atomic";
import type { AgentMessage, AgentTool } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionInternalSurface } from "../../src/core/agent-session-methods.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import {
	createHarness,
	getAssistantTexts,
	getMessageText,
	getUserTexts,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

// Image processing omits images it cannot decode, so the fixture must be a real PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const PAUSED_QUEUE_SETTLE_MS = 50;
const IDLE_DELIVERY_SETTLE_TIMEOUT_MS = 10_000;
const LIFECYCLE_EVENT_TYPES = new Set(["agent_start", "agent_end", "agent_settled"]);

function lifecycleEvents(harness: Harness): string[] {
	return harness.events.filter((event) => LIFECYCLE_EVENT_TYPES.has(event.type)).map((event) => event.type);
}

async function createWaitingHarness(
	options: {
		tools?: AgentTool[];
		extensionFactories?: Harness["session"]["extensionRunner"] extends never
			? never
			: Array<(atomic: ExtensionAPI) => void>;
		settings?: HarnessOptions["settings"];
	} = {},
): Promise<{
	harness: Harness;
	releaseToolExecution: () => void;
	promptPromise: Promise<void>;
	waitForToolStart: Promise<void>;
}> {
	let releaseToolExecution: (() => void) | undefined;
	const toolRelease = new Promise<void>((resolve) => {
		releaseToolExecution = resolve;
	});
	const waitTool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait for release",
		parameters: Type.Object({}),
		execute: async () => {
			await toolRelease;
			return {
				content: [{ type: "text", text: "released" }],
				details: {},
			};
		},
	};
	const harness = await createHarness({
		tools: [waitTool, ...(options.tools ?? [])],
		extensionFactories: options.extensionFactories,
		settings: options.settings,
	});

	const waitForToolStart = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "wait") {
				unsubscribe();
				resolve();
			}
		});
	});

	return {
		harness,
		releaseToolExecution: () => releaseToolExecution?.(),
		promptPromise: harness.session.prompt("start"),
		waitForToolStart,
	};
}

describe("AgentSession queue characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("dispatches extension commands immediately when prompted while idle", async () => {
		const commandRuns: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args) => {
							commandRuns.push(args);
						},
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("/testcmd hello world");

		expect(commandRuns).toEqual(["hello world"]);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.session.messages).toEqual([]);
	});

	it("delivers extension-origin steering messages before the next LLM call", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const waiting = await createWaitingHarness({
			extensionFactories: [
				(atomic) => {
					extensionApi = atomic;
				},
			],
		});
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const sawSteer = context.messages.some(
					(message) => message.role === "user" && getMessageText(message) === "steer now",
				);
				return fauxAssistantMessage(sawSteer ? "saw steer" : "missing steer");
			},
		]);

		await waitForToolStart;
		await new Promise((resolve) => setTimeout(resolve, 0));

		extensionApi?.sendUserMessage("steer now", { deliverAs: "steer" });
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "steer now"]);
		expect(getAssistantTexts(harness)).toContain("saw steer");
	});

	it("delivers follow-up messages only after the current run finishes", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		const assistantSeenBeforeFollowUp: string[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				assistantSeenBeforeFollowUp.push(
					...context.messages
						.filter((message) => message.role === "assistant")
						.map((message) =>
							message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n"),
						),
				);
				return fauxAssistantMessage("follow-up response");
			},
		]);

		await waitForToolStart;
		await harness.session.followUp("after current run");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "after current run"]);
		expect(assistantSeenBeforeFollowUp).toContain("");
		expect(getAssistantTexts(harness)).toContain("follow-up response");
	});

	it("delivers multiple steering messages in order in one-at-a-time mode", async () => {
		const waiting = await createWaitingHarness({ settings: { steeringMode: "one-at-a-time" } });
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("handled steer 1"),
			fauxAssistantMessage("handled steer 2"),
		]);

		await waitForToolStart;
		await harness.session.steer("steer 1");
		await harness.session.steer("steer 2");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "steer 1", "steer 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "handled steer 1", "handled steer 2"]);
	});

	it("delivers multiple follow-up messages in order in one-at-a-time mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			fauxAssistantMessage("handled follow-up 1"),
			fauxAssistantMessage("handled follow-up 2"),
		]);

		await waitForToolStart;
		await harness.session.followUp("follow-up 1");
		await harness.session.followUp("follow-up 2");
		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start", "follow-up 1", "follow-up 2"]);
		expect(getAssistantTexts(harness)).toEqual([
			"",
			"original turn complete",
			"handled follow-up 1",
			"handled follow-up 2",
		]);
	});

	it("delivers all steering messages in one batch in all mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.session.setSteeringMode("all");
		let batchedUserMessages: string[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				batchedUserMessages = context.messages
					.filter((message) => message.role === "user")
					.map((message) => getMessageText(message));
				return fauxAssistantMessage("batched steer response");
			},
		]);

		await waitForToolStart;
		await harness.session.steer("steer 1");
		await harness.session.steer("steer 2");
		releaseToolExecution();
		await promptPromise;

		expect(batchedUserMessages).toEqual(["start", "steer 1", "steer 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "batched steer response"]);
	});

	it("delivers all follow-up messages in one batch in all mode", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		harness.session.setFollowUpMode("all");
		let batchedUserMessages: string[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			(context) => {
				batchedUserMessages = context.messages
					.filter((message) => message.role === "user")
					.map((message) => getMessageText(message));
				return fauxAssistantMessage("batched follow-up response");
			},
		]);

		await waitForToolStart;
		await harness.session.followUp("follow-up 1");
		await harness.session.followUp("follow-up 2");
		releaseToolExecution();
		await promptPromise;

		expect(batchedUserMessages).toEqual(["start", "follow-up 1", "follow-up 2"]);
		expect(getAssistantTexts(harness)).toEqual(["", "original turn complete", "batched follow-up response"]);
	});

	it("queues custom messages with deliverAs steer while streaming", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawCustomMessage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "steer custom"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.sendCustomMessage(
			{ customType: "queue-test", content: "steer custom", display: true, details: { value: 1 } },
			{ deliverAs: "steer" },
		);
		releaseToolExecution();
		await promptPromise;

		expect(sawCustomMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "queue-test"),
		).toBe(true);
	});

	it("keeps excluded custom messages display-only while streaming", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawCustomMessage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "display only custom"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.sendCustomMessage(
			{ customType: "queue-test", content: "display only custom", display: true, details: { value: 1 } },
			{ triggerTurn: false, excludeFromContext: true },
		);
		releaseToolExecution();
		await promptPromise;

		expect(sawCustomMessage).toBe(false);
		const customMessage = harness.session.messages.find(
			(message) => message.role === "custom" && message.customType === "queue-test",
		);
		expect((customMessage as { excludeFromContext?: boolean } | undefined)?.excludeFromContext).toBe(true);
		expect(
			convertToLlm(harness.session.messages).some(
				(message) =>
					message.role === "user" &&
					typeof message.content !== "string" &&
					message.content.some((part) => part.type === "text" && part.text === "display only custom"),
			),
		).toBe(false);
	});

	it("queues custom messages with deliverAs followUp while streaming", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawCustomMessage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original turn complete"),
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "follow-up custom"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.sendCustomMessage(
			{ customType: "queue-test", content: "follow-up custom", display: true, details: { value: 1 } },
			{ deliverAs: "followUp" },
		);
		releaseToolExecution();
		await promptPromise;

		expect(sawCustomMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "queue-test"),
		).toBe(true);
	});

	it("injects nextTurn custom messages into the next prompt", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let sawCustomMessage = false;

		await harness.session.sendCustomMessage(
			{ customType: "next-turn", content: "carry this", display: true, details: {} },
			{ deliverAs: "nextTurn" },
		);

		harness.setResponses([
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "carry this"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("normal prompt");

		expect(sawCustomMessage).toBe(true);
		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"custom",
			"assistant",
		]);
	});

	it("updates pendingMessageCount and removes queued text before message_start is emitted", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		const countsAtQueuedMessageStart: number[] = [];

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		harness.session.subscribe((event) => {
			if (
				event.type === "message_start" &&
				event.message.role === "user" &&
				getMessageText(event.message) === "queued"
			) {
				countsAtQueuedMessageStart.push(harness.session.pendingMessageCount);
			}
		});

		await waitForToolStart;
		await harness.session.steer("queued");
		expect(harness.session.pendingMessageCount).toBe(1);
		releaseToolExecution();
		await promptPromise;

		expect(countsAtQueuedMessageStart).toEqual([0]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it.each(["steer", "followUp"] as const)(
		"announces the emptied %s queue before the queued message starts",
		async (lane) => {
			const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
			harnesses.push(harness);
			const sequence: string[] = [];
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("second reply"),
				fauxAssistantMessage("third reply"),
			]);
			harness.session.subscribe((event) => {
				if (event.type === "queue_update") {
					sequence.push(`queue:${event.steering.join(",")}/${event.followUp.join(",")}`);
				} else if (
					event.type === "message_start" &&
					event.message.role === "user" &&
					getMessageText(event.message) === "queued"
				) {
					sequence.push("start");
				}
			});

			await waitForToolStart;
			if (lane === "steer") await harness.session.steer("queued");
			else await harness.session.followUp("queued");
			releaseToolExecution();
			await promptPromise;

			expect(sequence).toEqual([lane === "steer" ? "queue:queued/" : "queue:/queued", "queue:/", "start"]);
		},
	);

	it.each(["steer", "followUp"] as const)(
		"delivers a %s queued without images with its content untouched",
		async (lane) => {
			const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness();
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("second reply"),
				fauxAssistantMessage("third reply"),
			]);
			const agent = harness.session.agent;
			const messages: Extract<AgentMessage, { role: "user" }>[] = [];
			const contentWhenQueued: Extract<AgentMessage, { role: "user" }>["content"][] = [];
			const record = (message: AgentMessage): void => {
				if (message.role !== "user") return;
				messages.push(message);
				contentWhenQueued.push(message.content);
			};
			const queueSteer = agent.steer.bind(agent);
			const queueFollowUp = agent.followUp.bind(agent);
			agent.steer = (message) => {
				record(message);
				queueSteer(message);
			};
			agent.followUp = (message) => {
				record(message);
				queueFollowUp(message);
			};

			await waitForToolStart;
			if (lane === "steer") await harness.session.steer("plain");
			else await harness.session.followUp("plain", []);
			releaseToolExecution();
			await promptPromise;

			expect(getUserTexts(harness)).toEqual(["start", "plain"]);
			expect(messages).toHaveLength(1);
			expect(messages[0].content).toBe(contentWhenQueued[0]);
		},
	);

	it.each(["steer", "followUp"] as const)(
		"gives back a %s message as typed after an earlier message rewritten to the same text was delivered",
		async (lane) => {
			const deliveredTurnStarted = Promise.withResolvers<void>();
			const releaseDeliveredTurn = Promise.withResolvers<void>();
			const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createWaitingHarness({
				extensionFactories: [
					(atomic) => {
						atomic.on("input", (event) =>
							event.text.startsWith("typed")
								? { action: "transform", text: "expanded" }
								: { action: "continue" },
						);
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				...(lane === "followUp" ? [fauxAssistantMessage("second reply")] : []),
				async () => {
					deliveredTurnStarted.resolve();
					await releaseDeliveredTurn.promise;
					return fauxAssistantMessage("reply to the delivered message");
				},
			]);

			await waitForToolStart;
			await harness.session.prompt("typed one", { streamingBehavior: lane });
			releaseToolExecution();
			await deliveredTurnStarted.promise;
			await harness.session.prompt("typed two", { streamingBehavior: lane });
			const cleared = harness.session.clearQueue();
			releaseDeliveredTurn.resolve();
			await promptPromise;

			expect(getUserTexts(harness)).toEqual(["start", "expanded"]);
			expect(cleared).toEqual(
				lane === "steer"
					? { steering: ["expanded"], followUp: [], typed: { steering: ["typed two"], followUp: [] } }
					: { steering: [], followUp: ["expanded"], typed: { steering: [], followUp: ["typed two"] } },
			);
		},
	);

	it("removes an image-only steering message after delivery (pi #8612)", async () => {
		const waiting = await createWaitingHarness();
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = waiting;
		harnesses.push(harness);
		let sawImage = false;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const user = [...context.messages].reverse().find((message) => message.role === "user");
				sawImage =
					user?.role === "user" &&
					typeof user.content !== "string" &&
					user.content.some((part) => part.type === "image");
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.steer("", [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }]);
		assert.equal(harness.session.pendingMessageCount, 1);
		releaseToolExecution();
		await promptPromise;

		assert.equal(sawImage, true);
		assert.equal(harness.session.agent.hasQueuedMessages(), false);
		assert.equal(harness.session.pendingMessageCount, 0);
	});

	it("throws when queueing an extension command with steer", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.registerCommand("testcmd", {
						description: "Test command",
						handler: async () => {},
					});
				},
			],
		});
		harnesses.push(harness);

		await expect(harness.session.steer("/testcmd queued")).rejects.toThrow(
			'Extension command "/testcmd" cannot be queued. Use prompt() or execute the command when not streaming.',
		);
	});

	it("throws when queueing an extension command with followUp", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.registerCommand("testcmd", {
						description: "Test command",
						handler: async () => {},
					});
				},
			],
		});
		harnesses.push(harness);

		await expect(harness.session.followUp("/testcmd queued")).rejects.toThrow(
			'Extension command "/testcmd" cannot be queued. Use prompt() or execute the command when not streaming.',
		);
	});

	it("delivers follow-ups queued during agent_end", async () => {
		let sent = false;
		const harness = await createHarness({
			extensionFactories: [
				(atomic: ExtensionAPI) => {
					atomic.on("agent_end", async () => {
						if (sent) return;
						sent = true;
						atomic.sendUserMessage("conflict report", { deliverAs: "followUp" });
					});
				},
			],
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("reply"), fauxAssistantMessage("follow-up reply")]);

		await harness.session.prompt("hello");
		await harness.session.agent.waitForIdle();

		expect(getUserTexts(harness)).toEqual(["hello", "conflict report"]);
	});

	it.each(["steer", "followUp"] as const)("delivers a %s queued while the session is idle", async (behavior) => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("reply to the queued message")]);
		await harness.session.prompt("first");

		await (behavior === "steer"
			? harness.session.steer("queued while idle")
			: harness.session.followUp("queued while idle"));
		await vi.waitFor(() =>
			assert.deepEqual(getAssistantTexts(harness), ["first reply", "reply to the queued message"]),
		);
		await harness.session.agent.waitForIdle();

		assert.deepEqual(getUserTexts(harness), ["first", "queued while idle"]);
		assert.deepEqual(harness.session.getSteeringMessages(), []);
		assert.deepEqual(harness.session.getFollowUpMessages(), []);
	});

	it.each(["steer", "followUp"] as const)(
		"settles the run that delivers a %s queued while the session is idle",
		async (behavior) => {
			let extensionSettles = 0;
			const harness = await createHarness({
				extensionFactories: [
					(atomic) => {
						atomic.on("agent_settled", () => {
							extensionSettles += 1;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("first reply"),
				fauxAssistantMessage("reply to the queued message"),
				fauxAssistantMessage("unexpected reply"),
			]);
			await harness.session.prompt("first");

			await (behavior === "steer"
				? harness.session.steer("queued while idle")
				: harness.session.followUp("queued while idle"));
			await vi.waitFor(() => assert.equal(harness.eventsOfType("agent_settled").length, 2), {
				timeout: IDLE_DELIVERY_SETTLE_TIMEOUT_MS,
			});
			await new Promise((resolve) => setTimeout(resolve, PAUSED_QUEUE_SETTLE_MS));

			assert.deepEqual(lifecycleEvents(harness), [
				"agent_start",
				"agent_end",
				"agent_settled",
				"agent_start",
				"agent_end",
				"agent_settled",
			]);
			assert.equal(extensionSettles, 2, "extensions did not see the delivering run settle");
			assert.deepEqual(getUserTexts(harness), ["first", "queued while idle"]);
			assert.equal(harness.session.isStreaming, false);
		},
	);

	it.each(["steer", "followUp"] as const)(
		"delivers a %s queued while the finished run flushes its custom messages",
		async (behavior) => {
			const harness = await createHarness();
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("first reply"),
				fauxAssistantMessage("reply to the queued message"),
				fauxAssistantMessage("unexpected reply"),
			]);
			const session = harness.session as typeof harness.session &
				Pick<AgentSessionInternalSurface, "_flushPendingCustomMessages">;
			const flush = session._flushPendingCustomMessages.bind(session);
			let armed = false;
			let flushEntered: () => void = () => {};
			const entered = new Promise<void>((resolve) => {
				flushEntered = resolve;
			});
			let releaseFlush: () => void = () => {};
			const released = new Promise<void>((resolve) => {
				releaseFlush = resolve;
			});
			session.subscribe((event) => {
				if (event.type === "agent_end") armed = true;
			});
			session._flushPendingCustomMessages = async () => {
				if (armed) {
					armed = false;
					flushEntered();
					await released;
				}
				return flush();
			};

			const firstRun = session.prompt("first");
			await entered;
			const queued =
				behavior === "steer" ? session.steer("queued during flush") : session.followUp("queued during flush");
			await queued;
			releaseFlush();
			await firstRun;
			await vi.waitFor(
				() => assert.deepEqual(getAssistantTexts(harness), ["first reply", "reply to the queued message"]),
				{ timeout: IDLE_DELIVERY_SETTLE_TIMEOUT_MS },
			);
			await vi.waitFor(() => assert.equal(harness.eventsOfType("agent_settled").length, 2), {
				timeout: IDLE_DELIVERY_SETTLE_TIMEOUT_MS,
			});

			assert.deepEqual(getUserTexts(harness), ["first", "queued during flush"]);
			assert.deepEqual(session.getSteeringMessages(), []);
			assert.deepEqual(session.getFollowUpMessages(), []);
		},
	);

	it("leaves a steer queued on a session with no messages until the next prompt", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("reply to both"), fauxAssistantMessage("unexpected reply")]);

		await harness.session.steer("queued before any prompt");
		await new Promise((resolve) => setTimeout(resolve, PAUSED_QUEUE_SETTLE_MS));

		assert.deepEqual(lifecycleEvents(harness), []);
		assert.deepEqual(harness.session.getSteeringMessages(), ["queued before any prompt"]);

		await harness.session.prompt("first");
		await harness.session.agent.waitForIdle();
		assert.deepEqual(getUserTexts(harness), ["first", "queued before any prompt"]);
		assert.deepEqual(harness.session.getSteeringMessages(), []);
	});

	it("leaves a steer queued after an aborted run until the next prompt", async () => {
		const waiting = await createWaitingHarness();
		const { harness } = waiting;
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("reply to both"),
			fauxAssistantMessage("unexpected reply"),
		]);
		await waiting.waitForToolStart;
		const aborted = harness.session.abort();
		waiting.releaseToolExecution();
		await aborted;
		await waiting.promptPromise;

		await harness.session.steer("queued after abort");
		await new Promise((resolve) => setTimeout(resolve, PAUSED_QUEUE_SETTLE_MS));

		assert.deepEqual(getUserTexts(harness), ["start"]);
		assert.deepEqual(harness.session.getSteeringMessages(), ["queued after abort"]);

		await harness.session.prompt("next");
		await harness.session.agent.waitForIdle();
		assert.deepEqual(getUserTexts(harness), ["start", "next", "queued after abort"]);
		assert.deepEqual(harness.session.getSteeringMessages(), []);
	});

	it("keeps a steer queued while idle until a paused session resumes", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("unexpected reply")]);
		await harness.session.prompt("first");

		harness.session.pauseQueuedMessages();
		await harness.session.steer("held while paused");
		await new Promise((resolve) => setTimeout(resolve, PAUSED_QUEUE_SETTLE_MS));

		assert.deepEqual(getAssistantTexts(harness), ["first reply"]);
		assert.deepEqual(harness.session.getSteeringMessages(), ["held while paused"]);
	});
});
