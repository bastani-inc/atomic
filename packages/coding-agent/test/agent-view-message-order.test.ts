/**
 * Messages typed to a subagent shown on the host's screen reach the engine as `agent_view_prompt` commands, which run
 * in the engine's concurrent lane so a message the subagent has not taken yet never holds the host's panel. Two
 * messages typed to the same subagent still reach its queue in the order they were typed, also while the engine's
 * output is backed up and each command waits for it before it runs.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { writeRawStdout } from "../src/core/output-guard.ts";
import { createRpcInputLineHandler } from "../src/modes/rpc/rpc-input.ts";
import { createRpcInputScheduler } from "../src/modes/rpc/rpc-input-scheduler.ts";
import { createRpcSuccessResponse } from "../src/modes/rpc/rpc-responses.ts";
import type { EngineRpcCommand } from "../src/modes/rpc/rpc-types.ts";
import { waitFor } from "./helpers/busy-submission-rig.js";

type WriteCallback = (error?: Error | null) => void;

const originalWrite = process.stdout.write;
/** Writes to stdout the test has not let finish yet, oldest first: the host reads the engine's output slowly. */
const held: WriteCallback[] = [];

afterEach(() => {
	process.stdout.write = originalWrite;
	for (const callback of held.splice(0)) callback();
});

/** The engine's stdout, backed up: each write finishes only when the test lets it. */
function backUpStdout(): void {
	process.stdout.write = ((_chunk: unknown, ...rest: unknown[]) => {
		const callback = rest.find((value): value is WriteCallback => typeof value === "function");
		if (callback) held.push(callback);
		return true;
	}) as typeof process.stdout.write;
}

/** Let the oldest held write finish, then let the writes and commands it unblocks run. */
async function finishOldestWrite(): Promise<void> {
	held.shift()?.();
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

test("two messages typed to one subagent reach its queue in the order typed while the engine's output is backed up", async () => {
	const queued: string[] = [];
	const handleLine = createRpcInputLineHandler({
		output: (record) => writeRawStdout(`${JSON.stringify(record)}\n`),
		pendingExtensionRequests: new Map(),
		handleCommand: async (command: EngineRpcCommand) => {
			if (command.type === "agent_view_prompt") queued.push(command.message);
			return createRpcSuccessResponse(command.id, command.type, {});
		},
		checkShutdownRequested: async () => {},
		// As the interactive engine announces each request it takes, on the same output.
		announceRequestAccepted: (requestId, command) =>
			writeRawStdout(`${JSON.stringify({ type: "engine_request_accepted", requestId, command })}\n`),
	});
	const dispatch = createRpcInputScheduler(handleLine);
	backUpStdout();

	dispatch('{"id":"p1","type":"agent_view_prompt","viewId":"view-1","message":"first"}');
	dispatch('{"id":"p2","type":"agent_view_prompt","viewId":"view-1","message":"second"}');
	for (let i = 0; i < 20 && queued.length < 2; i++) await finishOldestWrite();

	assert.deepEqual(queued, ["first", "second"]);
});

test("a message to one subagent never waits for a message to another, nor holds the host's panel", async () => {
	const firstHeld = Promise.withResolvers<void>();
	const started: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const command = JSON.parse(line) as { type: string; message?: string };
		started.push(command.message ?? command.type);
		if (command.message === "to view 1") await firstHeld.promise;
	});

	dispatch('{"type":"agent_view_prompt","viewId":"view-1","message":"to view 1"}');
	dispatch('{"type":"agent_view_prompt","viewId":"view-1","message":"to view 1, later"}');
	dispatch('{"type":"agent_view_prompt","viewId":"view-2","message":"to view 2"}');
	dispatch('{"type":"open_agent_panel"}');
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ["to view 1", "to view 2", "open_agent_panel"]);

	firstHeld.resolve();
	await waitFor("the later message to view 1", () => started.includes("to view 1, later"));
	assert.deepEqual(started, ["to view 1", "to view 2", "open_agent_panel", "to view 1, later"]);
});
