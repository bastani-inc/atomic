/**
 * A queued message the subagent takes, on the isolated engine's host: the engine sends the view's status (its queued
 * rows) and its transcript frames as separate messages, and the host may paint after any one of them. Each message
 * the host takes leaves the taken message on screen, queued or in the transcript.
 */
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { getKeybindings, setKeybindings } from "@bastani/atomic-tui";
import { afterEach, beforeEach, describe, test } from "vitest";
import { taskFixture } from "../../../test/helpers/task-projection.js";
import type { AgentSession } from "../src/core/agent-session.js";
import type { ExtensionUIContext } from "../src/core/extensions/index.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { bindOwnerTaskStore } from "../src/core/tasks/owner-store.js";
import type { ExtensionFactory } from "../src/index.js";
import { AgentViewSwitcher } from "../src/modes/interactive/agent-view/agent-view-switcher.ts";
import { openRemoteAgentViewPort, type RemoteAgentViewPort } from "../src/modes/interactive/agent-view/remote-port.ts";
import { SteeringQueueController } from "../src/modes/interactive/steering-queue-controller.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../src/modes/interactive-engine/engine-custom-ui.ts";
import {
	type InteractiveEngineCommand,
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../src/modes/interactive-engine/protocol.ts";
import { RemoteComponentController } from "../src/modes/interactive-engine/remote-component.ts";
import { bindEngineAgentView, handleAgentViewCommand } from "../src/modes/rpc/agent-view-rpc.ts";
import type { AgentViewRpcCommandBody } from "../src/modes/rpc/agent-view-rpc-types.ts";
import { engineAgentViews } from "../src/modes/rpc/agent-view-rpc-view.ts";
import { asAcceptedRequestFailure } from "../src/modes/rpc/rpc-transport-error.ts";
import { flush, mainScreen } from "./helpers/agent-view-screen.ts";
import { createGate, type Gate, holdTool, releaseOpenGates, waitFor } from "./helpers/busy-submission-rig.js";
import { busyTurnResponses, childTranscript } from "./helpers/steering-chats.js";
import { createHarness, getMessageText, type Harness } from "./suite/harness.js";

const WIDTH = 80;

let previousKeys: ReturnType<typeof getKeybindings>;
beforeEach(() => {
	initTheme("dark");
	previousKeys = getKeybindings();
	setKeybindings(new KeybindingsManager());
});
afterEach(() => {
	releaseOpenGates();
	setKeybindings(previousKeys);
});

/** An extension whose `message_start` hook waits on `gate` for the user message `text`. */
function holdMessageStart(text: string, gate: Gate): ExtensionFactory {
	return (atomic) => {
		atomic.on("message_start", async (event) => {
			if (event.message.role !== "user" || getMessageText(event.message) !== text) return;
			gate.entered.resolve();
			await gate.release.promise;
		});
	};
}

/** What the host holds after it took one engine message: the queued rows it draws and the transcript it draws. */
interface HostState {
	readonly after: InteractiveEngineMessage["type"];
	readonly queued: readonly string[];
	readonly transcript: readonly string[];
}

/**
 * The engine (its custom UI and agent views over the task store the child is bound to) wired to a host screen. Every
 * engine message reaches the host at once, and `states` records the host after each one.
 */
async function isolatedSubagent(child: Harness) {
	const fixture = taskFixture();
	await fixture.start("Steered subagent");
	// Esc pauses the child's own session, as the in-process child binding lets it.
	fixture.runners[0]!.context.bindTranscript({
		...childTranscript(child),
		pauseTurn: () => child.session.pauseTurn(),
	});
	const taskId = fixture.store.tasks[0]!.ref.taskId;
	const ui = mainScreen();
	const hostListeners = new Set<(message: InteractiveEngineMessage) => void>();
	const states: HostState[] = [];
	/**
	 * What the engine did, in order: drew the view's transcript, or sent the view's status. A status sent right after a
	 * draw, before the microtasks that draw queued have run, reads `painted, then status …`: the engine paints a frame
	 * for a status just before it sends it that way. A repaint the transcript asked for on its own, such as a running
	 * tool's spinner, runs in a timer callback of its own, and the view's status comes in a later callback.
	 */
	const engineSteps: string[] = [];
	/** Whether the engine drew the transcript since the microtasks queued by its last draw ran. */
	let drewThisTurn = false;
	let port: RemoteAgentViewPort | undefined;
	/**
	 * The engine dies at its answer to a command of this type: nothing it sends afterwards reaches the host. `after`, the
	 * answer is the last thing that does; `before`, it is lost too, and the host learns of the loss (`lost`) before the
	 * request fails, as the RPC client ends a generation before it fails that generation's requests.
	 */
	let cut:
		| { readonly type: AgentViewRpcCommandBody["type"]; readonly answer: "after" }
		| { readonly type: AgentViewRpcCommandBody["type"]; readonly answer: "before"; readonly lost: () => void }
		| undefined;
	let engineLost = false;
	/** After the answer to a command of this type, the engine's view statuses no longer reach the host. */
	let holdStatusesAfter: AgentViewRpcCommandBody["type"] | undefined;
	let statusesHeld = false;
	/** Just before the answer to a command of this type, the host reads again a status the engine sent before it. */
	/** The host takes only status events, as one from before answers carried a status: it ignores an answer's. */
	let ignoreAnswerStatus = false;
	let staleStatusBefore:
		| { readonly type: AgentViewRpcCommandBody["type"]; readonly status: InteractiveEngineMessage }
		| undefined;
	let lastStatus: InteractiveEngineMessage | undefined;
	const deliver = (message: InteractiveEngineMessage) => {
		if (engineLost) return;
		if (statusesHeld && message.type === "engine_agent_view_status") return;
		if (message.type === "engine_agent_view_status") lastStatus = message;
		if (message.type === "engine_agent_view_status") {
			const rows = [...message.status.queued.steering, ...message.status.queued.followUp].join(",");
			engineSteps.push(`${drewThisTurn ? "painted, then status" : "status"} ${rows}`);
		}
		for (const listener of [...hostListeners]) listener(message);
		if (port === undefined) return;
		// The rows the host draws above its prompt: the messages being delivered, then the queue.
		const { queued, delivering } = port.status();
		states.push({
			after: message.type,
			queued: [
				...(delivering?.steering ?? []),
				...queued.steering,
				...(delivering?.followUp ?? []),
				...queued.followUp,
			],
			transcript: port.transcript.render(WIDTH).map((line) => stripVTControlCharacters(line).trim()),
		});
	};
	const customUi = new EngineCustomUiService((line) => {
		const message = parseInteractiveEngineMessage(line);
		if (message) deliver(message);
	}, new KeybindingsManager());
	const session = {} as AgentSession;
	bindOwnerTaskStore(session, fixture.store);
	const unbind = bindEngineAgentView({
		session,
		send: deliver,
		customUi,
		ui: {
			getChatRenderSettings: () => ({}),
			getFooterDataProvider: () => undefined,
			notify: () => {},
		} as unknown as ExtensionUIContext,
	});
	const runtime = {
		onEngineMessage: (listener: (message: InteractiveEngineMessage) => void) => {
			hostListeners.add(listener);
			return () => hostListeners.delete(listener);
		},
		onGenerationEnded: () => () => {},
		sendEngineCommand: (command: InteractiveEngineCommand) => {
			customUi.handleLine(serializeInteractiveEngineFrame(command));
		},
		getGeneration: () => 1,
		async requestAgentView<T>(
			command: AgentViewRpcCommandBody,
			options?: { readonly onAnswer?: (data: T) => void },
		): Promise<T> {
			const response = await handleAgentViewCommand(command, session);
			// An answer the engine would send after it was lost never comes.
			if (engineLost) throw asAcceptedRequestFailure(new Error("The engine was lost"));
			if (command.type === cut?.type && cut.answer === "before") {
				engineLost = true;
				cut.lost();
				throw asAcceptedRequestFailure(new Error("The engine was lost"));
			}
			if (command.type === staleStatusBefore?.type) deliver(staleStatusBefore.status);
			// As the RPC client reports it: where the answer arrives among the engine's messages.
			if (response.success) {
				const data = (response as { data?: unknown }).data;
				const { status: _status, ...withoutStatus } = (data ?? {}) as { status?: unknown };
				options?.onAnswer?.((ignoreAnswerStatus && typeof data === "object" ? withoutStatus : data) as T);
			}
			if (command.type === cut?.type) engineLost = true;
			if (command.type === holdStatusesAfter) statusesHeld = true;
			if (!response.success) throw new Error(response.error);
			return (response as { data?: unknown }).data as T;
		},
	};
	new RemoteComponentController(
		runtime as never,
		{
			requestRender: () => ui.tui.requestRender(),
			setWidget: () => {},
			custom: () => new Promise(() => {}),
			onWidgetRelease: () => () => {},
		} as unknown as ExtensionUIContext,
		{ isFullscreen: () => true, onRendererReplaced: () => () => {} },
	);
	const switcher = new AgentViewSwitcher(
		(id) => openRemoteAgentViewPort(runtime as never, id, { width: WIDTH, rows: 16 }),
		() => {},
	);
	const uninstall = ui.bind(switcher);
	assert.equal(await switcher.view(taskId), true);
	const viewed = switcher.viewed;
	assert.equal(viewed.kind, "agent");
	port = viewed.kind === "agent" ? (viewed.port as RemoteAgentViewPort) : undefined;
	const enginePort = port === undefined ? undefined : engineAgentViews(session).port(port.viewId);
	if (enginePort !== undefined) {
		const draw = enginePort.transcript.render.bind(enginePort.transcript);
		enginePort.transcript.render = (width) => {
			engineSteps.push("draw transcript");
			if (!drewThisTurn) {
				drewThisTurn = true;
				queueMicrotask(() => {
					drewThisTurn = false;
				});
			}
			return draw(width);
		};
	}
	ui.screen();
	if (port === undefined) throw new Error("the host shows no subagent");
	return {
		ui,
		states,
		engineSteps,
		/** The host's port on the subagent. */
		port,
		/** Lose the engine the moment its answer to the next command of `type` leaves it. */
		loseEngineAfterAnswerTo(type: AgentViewRpcCommandBody["type"]) {
			cut = { type, answer: "after" };
		},
		/** Lose the engine just before its answer to the next command of `type` leaves it; `lost` is the host's report. */
		/**
		 * Just before the answer to the next command of `type`, the host reads again the last status the engine sent before
		 * now, as an older status still on its way arrives.
		 */
		readStaleStatusBeforeAnswerTo(type: AgentViewRpcCommandBody["type"]) {
			if (lastStatus === undefined) throw new Error("no status yet");
			staleStatusBefore = { type, status: lastStatus };
		},
		/** The host ignores the status an answer carries, as a host from before answers carried one. */
		ignoreStatusInAnswers() {
			ignoreAnswerStatus = true;
		},
		/** From the answer to the next command of `type` on, no view status reaches the host. */
		holdStatusesAfterAnswerTo(type: AgentViewRpcCommandBody["type"]) {
			holdStatusesAfter = type;
		},
		loseEngineBeforeAnswerTo(type: AgentViewRpcCommandBody["type"], lost: () => void) {
			cut = { type, answer: "before", lost };
		},
		dispose: async () => {
			uninstall();
			unbind();
			customUi.dispose();
			await fixture.dispose();
		},
	};
}

/** The host's prompt while it shows the subagent: one steering controller over its port, as `agentSteering` makes. */
function hostSteering(port: RemoteAgentViewPort): SteeringQueueController {
	return new SteeringQueueController(port.steering, {
		held: () => [],
		takeHeld: () => ({ messages: [], putBack: () => {} }),
		changed: () => {},
		requestRender: () => {},
	});
}

describe("a queued message the isolated engine's subagent takes", () => {
	for (const lane of ["steer", "followUp"] as const) {
		test(`is on the host's screen after every engine message, queued or in the transcript (${lane})`, async () => {
			const hook = createGate();
			const toolHold = createGate();
			const child = await createHarness({
				tools: [holdTool(toolHold)],
				extensionFactories: [holdMessageStart("later one", hook)],
			});
			child.setResponses(busyTurnResponses());
			const view = await isolatedSubagent(child);
			try {
				const turn = child.session.prompt("first").catch(() => {});
				await toolHold.entered.promise;
				await child.session.prompt("later one", { streamingBehavior: lane });
				await waitFor(
					"the queued row on the host",
					() => view.states.at(-1)?.queued.includes("later one") === true,
				);
				const from = view.states.length - 1;

				toolHold.release.resolve();
				await hook.entered.promise;
				await flush();
				hook.release.resolve();
				await waitFor(
					"the message in the host's transcript",
					() => view.states.at(-1)?.transcript.includes("later one") === true,
				);
				await waitFor("the queued row to leave", () => view.states.at(-1)?.queued.includes("later one") === false);
				await turn;

				const gaps = view.states
					.slice(from)
					.filter((state) => !state.queued.includes("later one") && !state.transcript.includes("later one"));
				assert.deepEqual(
					gaps.map((state) => state.after),
					[],
					"after these engine messages the host showed the message neither queued nor in the transcript",
				);
			} finally {
				hook.release.resolve();
				toolHold.release.resolve();
				await view.dispose();
				await child.cleanup();
			}
		});
	}

	test("a queue taken back without a delivery sends its status without painting a frame for it first, as before", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			// The first message is on the host before anything is queued. A message that reaches the transcript after the
			// queued row's status was sent would look, when a row goes, like the delivery of that row, whose frame is
			// painted ahead of the status (#6071).
			await waitFor(
				"the first message in the host's transcript",
				() => view.states.at(-1)?.transcript.includes("first") === true,
			);
			await child.session.prompt("later one", { streamingBehavior: "steer" });
			await waitFor("the queued row on the host", () => view.states.at(-1)?.queued.includes("later one") === true);
			await flush();
			view.engineSteps.length = 0;

			// Alt+Up takes the queue back: nothing reaches the transcript, so no frame is painted ahead of the status. The
			// running tool's spinner may still repaint the transcript on its own before the status goes.
			child.session.clearQueue();
			await waitFor("the cleared status", () => view.engineSteps.some((step) => step.endsWith("status ")));
			assert.equal(
				view.engineSteps.find((step) => step.endsWith("status ")),
				"status ",
				view.engineSteps.join("\n"),
			);

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});
});

describe("a message typed to the isolated engine's subagent while it works", () => {
	test("comes back when the engine is lost the moment its answer leaves it, before it sends anything else", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);

			view.loseEngineAfterAnswerTo("agent_view_prompt");
			assert.deepEqual(await steering.submit("typed while it works", "auto"), { kind: "queued" });

			// What the host gives back when the engine is lost (`attachLostAgentQueueNotices`): what the subagent listed, what
			// it accepted unlisted, and what was still on its way.
			steering.loseTarget();
			assert.deepEqual(steering.recoverTarget(), ["typed while it works"]);

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});

	test("comes back once when the engine is lost just before its answer leaves it", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);

			let recovered: string[] | undefined;
			view.loseEngineBeforeAnswerTo("agent_view_prompt", () => {
				steering.loseTarget();
				recovered = steering.recoverTarget();
			});
			const result = await steering.submit("typed while it works", "auto");
			assert.deepEqual(recovered, ["typed while it works"]);
			// Not refused: a refused message would go back to the prompt a second time.
			assert.notEqual(result.kind, "refused");

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});

	test("taken back with Alt+Up, comes back from the engine's loss just before that answer leaves it", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("typed while it works", "auto"), { kind: "queued" });
			await waitFor("the message listed on the host", () =>
				view.port.status().queued.steering.includes("typed while it works"),
			);

			// The take-back's answer carries the messages, so nothing the engine sends ahead of it may drop them from the
			// queue the host recovers from.
			let recovered: string[] | undefined;
			view.loseEngineBeforeAnswerTo("agent_view_clear_queue", () => {
				steering.loseTarget();
				recovered = steering.recoverTarget();
			});
			await assert.rejects(steering.restoreAll(() => ""));
			assert.deepEqual(recovered, ["typed while it works"]);

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});
	test("taken back with Alt+Up, is not given back again when the engine is lost the moment that answer leaves it", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("typed while it works", "auto"), { kind: "queued" });
			await waitFor("the message listed on the host", () =>
				view.port.status().queued.steering.includes("typed while it works"),
			);

			view.loseEngineAfterAnswerTo("agent_view_clear_queue");
			assert.deepEqual((await steering.restoreAll(() => ""))?.messages, ["typed while it works"]);

			// It is back in the prompt already: the engine's loss gives back nothing more.
			steering.loseTarget();
			assert.equal(steering.recoverTarget(), undefined);

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});

	test("typed after Alt+Up's answer and before the next status, comes back alone when the engine is lost", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("taken back", "auto"), { kind: "queued" });
			await waitFor("the message listed on the host", () =>
				view.port.status().queued.steering.includes("taken back"),
			);
			// Alt+Up's answer comes, then the engine sends nothing more until it answers the next message, and is lost.
			view.holdStatusesAfterAnswerTo("agent_view_clear_queue");
			assert.deepEqual((await steering.restoreAll(() => ""))?.messages, ["taken back"]);
			view.loseEngineAfterAnswerTo("agent_view_prompt");
			assert.deepEqual(await steering.submit("typed after", "auto"), { kind: "queued" });

			steering.loseTarget();
			assert.deepEqual(steering.recoverTarget(), ["typed after"]);

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});
	test("taken back with Esc, is not given back again when the engine is lost the moment that answer leaves it", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("typed while it works", "auto"), { kind: "queued" });
			await waitFor("the message listed on the host", () =>
				view.port.status().queued.steering.includes("typed while it works"),
			);

			view.loseEngineAfterAnswerTo("agent_view_pause");
			const pausing = view.port.pause();
			// Esc's answer comes once the turn's tool call ends.
			toolHold.release.resolve();
			const paused = await pausing;
			assert.deepEqual(paused.ok ? paused.value.steering : paused.error, ["typed while it works"]);

			steering.loseTarget();
			assert.equal(steering.recoverTarget(), undefined);
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});

	test("listed while Esc waits for the turn to end, comes back when the engine is lost the moment Esc's answer leaves it", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("old", "auto"), { kind: "queued" });
			await waitFor("the old message listed on the host", () => view.port.status().queued.steering.includes("old"));

			view.loseEngineAfterAnswerTo("agent_view_pause");
			let answered = false;
			const pausing = view.port.pause().then((result) => {
				answered = true;
				return result;
			});
			// Esc took the old message back at once, and waits for the turn's tool call to end before it answers.
			await waitFor("the old message taken back", () => child.session.getSteeringMessages().length === 0);
			assert.deepEqual(await steering.submit("newer", "auto"), { kind: "queued" });
			await waitFor("the newer message listed on the host", () =>
				view.port.status().queued.steering.includes("newer"),
			);
			assert.equal(answered, false);
			toolHold.release.resolve();
			const paused = await pausing;
			assert.deepEqual(paused.ok ? paused.value.steering : paused.error, ["old"]);

			steering.loseTarget();
			assert.deepEqual(steering.recoverTarget(), ["newer"]);
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});

	test("taken back with Alt+Up, is not given back again when an older status arrives just before that answer and the engine is lost", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("typed while it works", "auto"), { kind: "queued" });
			await waitFor("the message listed on the host", () =>
				view.port.status().queued.steering.includes("typed while it works"),
			);

			// A status the engine sent before it took the queue back, still listing the message, reaches the host just
			// before the answer; then the engine is lost.
			view.readStaleStatusBeforeAnswerTo("agent_view_clear_queue");
			view.loseEngineAfterAnswerTo("agent_view_clear_queue");
			assert.deepEqual((await steering.restoreAll(() => ""))?.messages, ["typed while it works"]);

			steering.loseTarget();
			assert.equal(steering.recoverTarget(), undefined);

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});
	test("typed again with the same text after Alt+Up took it back, is listed on the host at the engine's next update", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("same text", "auto"), { kind: "queued" });
			await waitFor("the message listed on the host", () =>
				view.port.status().queued.steering.includes("same text"),
			);
			assert.deepEqual((await steering.restoreAll(() => ""))?.messages, ["same text"]);
			assert.deepEqual(view.port.status().queued.steering, []);

			// The subagent's queue is as it was before Alt+Up: the engine still tells the host, which took the empty one.
			assert.deepEqual(await steering.submit("same text", "auto"), { kind: "queued" });
			assert.deepEqual(child.session.getSteeringMessages(), ["same text"]);
			await flush();
			assert.deepEqual(view.port.status().queued.steering, ["same text"]);

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});
	test("taken back with Alt+Up, leaves the queue empty on a host that takes only status events", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			const turn = child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("taken back", "auto"), { kind: "queued" });
			await waitFor("the message listed on the host", () =>
				view.port.status().queued.steering.includes("taken back"),
			);

			view.ignoreStatusInAnswers();
			assert.deepEqual((await steering.restoreAll(() => ""))?.messages, ["taken back"]);
			await flush();
			assert.deepEqual(view.port.status().queued.steering, []);

			toolHold.release.resolve();
			await turn;
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});

	test("taken back with Esc, comes back when the engine is lost while Esc waits for the turn to end", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			void child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("old", "auto"), { kind: "queued" });
			await waitFor("the old message listed on the host", () => view.port.status().queued.steering.includes("old"));

			// Esc takes the message out of the subagent's queue at once, and answers once the turn's tool call ends.
			view.port.pause().catch(() => {});
			await waitFor("the old message taken back", () => child.session.getSteeringMessages().length === 0);
			assert.deepEqual(await steering.submit("newer", "auto"), { kind: "queued" });
			await waitFor("the newer message listed on the host", () =>
				view.port.status().queued.steering.includes("newer"),
			);
			await flush();

			// The engine is lost before Esc answers: what Esc took is in neither the subagent's queue nor an answer.
			steering.loseTarget();
			assert.deepEqual(steering.recoverTarget(), ["old", "newer"]);
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});
	test("taken back by two Esc presses on their way, all comes back when the engine is lost before either answers", async () => {
		const toolHold = createGate();
		const child = await createHarness({ tools: [holdTool(toolHold)] });
		child.setResponses(busyTurnResponses());
		const view = await isolatedSubagent(child);
		try {
			void child.session.prompt("first").catch(() => {});
			await toolHold.entered.promise;
			await waitFor("the subagent working on the host", () => view.port.status().busy);
			const steering = hostSteering(view.port);
			assert.deepEqual(await steering.submit("old", "auto"), { kind: "queued" });
			await waitFor("the old message listed on the host", () => view.port.status().queued.steering.includes("old"));

			// The first Esc takes the old message and waits for the turn to end; a newer message is queued and listed,
			// and a second Esc takes it while the first still waits.
			view.port.pause().catch(() => {});
			await waitFor("the old message taken back", () => child.session.getSteeringMessages().length === 0);
			assert.deepEqual(await steering.submit("newer", "auto"), { kind: "queued" });
			await waitFor("the newer message listed on the host", () =>
				view.port.status().queued.steering.includes("newer"),
			);
			view.port.pause().catch(() => {});
			await waitFor("the newer message taken back", () => child.session.getSteeringMessages().length === 0);
			await flush();

			steering.loseTarget();
			assert.deepEqual(steering.recoverTarget(), ["old", "newer"]);
		} finally {
			toolHold.release.resolve();
			await view.dispose();
			await child.cleanup();
		}
	});
});
