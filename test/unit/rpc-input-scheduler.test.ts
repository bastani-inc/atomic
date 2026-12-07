import assert from "node:assert/strict";
import { test } from "vitest";
import {
	createRpcCommandHandler,
	type RpcCommandHandler,
} from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.ts";
import { createRpcInputLineHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-input.ts";
import {
	createRpcInputScheduler,
	isConcurrentRpcControlLine,
} from "../../packages/coding-agent/src/modes/rpc/rpc-input-scheduler.ts";
import {
	createRpcSuccessResponse,
	type RpcOutputRecord,
} from "../../packages/coding-agent/src/modes/rpc/rpc-responses.ts";
import { sleep } from "../helpers/runtime.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("abort_compaction reaches a running compact command without waiting for it to finish", async () => {
	const compact = deferred();
	const abortHandled = deferred();
	const calls: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		calls.push(`${type}:start`);
		if (type === "compact") await compact.promise;
		if (type === "abort_compaction") abortHandled.resolve();
		calls.push(`${type}:end`);
	});

	dispatch('{"id":"compact","type":"compact"}');
	dispatch('{"id":"abort","type":"abort_compaction"}');

	await Promise.race([
		abortHandled.promise,
		sleep(50).then(() => {
			throw new Error("abort_compaction remained queued behind compact");
		}),
	]);
	assert.deepEqual(calls, ["compact:start", "abort_compaction:start", "abort_compaction:end"]);

	compact.resolve();
	await sleep(0);
	assert.deepEqual(calls, ["compact:start", "abort_compaction:start", "abort_compaction:end", "compact:end"]);
});

test("pause_queued_messages reaches a running prompt before abort", async () => {
	const prompt = deferred();
	const pauseHandled = deferred();
	const calls: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		calls.push(`${type}:start`);
		if (type === "prompt") await prompt.promise;
		if (type === "pause_queued_messages") pauseHandled.resolve();
		calls.push(`${type}:end`);
	});

	dispatch('{"type":"prompt"}');
	dispatch('{"type":"pause_queued_messages"}');
	await Promise.race([
		pauseHandled.promise,
		sleep(50).then(() => {
			throw new Error("pause remained queued behind prompt");
		}),
	]);
	assert.deepEqual(calls, ["prompt:start", "pause_queued_messages:start", "pause_queued_messages:end"]);

	prompt.resolve();
	await sleep(0);
});

test("clear_queue reaches a running prompt without waiting for it to finish", async () => {
	const prompt = deferred();
	const clearHandled = deferred();
	const calls: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		calls.push(`${type}:start`);
		if (type === "prompt") await prompt.promise;
		if (type === "clear_queue") clearHandled.resolve();
		calls.push(`${type}:end`);
	});

	dispatch('{"type":"prompt"}');
	dispatch('{"type":"clear_queue"}');
	await Promise.race([
		clearHandled.promise,
		sleep(50).then(() => {
			throw new Error("clear_queue remained queued behind prompt");
		}),
	]);
	assert.deepEqual(calls, ["prompt:start", "clear_queue:start", "clear_queue:end"]);

	prompt.resolve();
	await sleep(0);
});

test("resume_queued_messages reaches a running prompt without waiting for it to finish", async () => {
	const prompt = deferred();
	const resumeHandled = deferred();
	const calls: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		calls.push(`${type}:start`);
		if (type === "prompt") await prompt.promise;
		if (type === "resume_queued_messages") resumeHandled.resolve();
		calls.push(`${type}:end`);
	});

	dispatch('{"type":"prompt"}');
	dispatch('{"type":"resume_queued_messages"}');
	await Promise.race([
		resumeHandled.promise,
		sleep(50).then(() => {
			throw new Error("resume_queued_messages remained queued behind prompt");
		}),
	]);
	assert.deepEqual(calls, ["prompt:start", "resume_queued_messages:start", "resume_queued_messages:end"]);

	prompt.resolve();
	await sleep(0);
});

test("ordinary RPC commands remain ordered while a command is running", async () => {
	const compact = deferred();
	const calls: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		calls.push(`${type}:start`);
		if (type === "compact") await compact.promise;
		calls.push(`${type}:end`);
	});

	dispatch('{"type":"compact"}');
	dispatch('{"type":"get_state"}');
	await sleep(0);
	assert.deepEqual(calls, ["compact:start"]);

	compact.resolve();
	await sleep(0);
	assert.deepEqual(calls, ["compact:start", "compact:end", "get_state:start", "get_state:end"]);
});

test("host protocol responses bypass a running RPC command", async () => {
	const compact = deferred();
	const handled: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		handled.push(type);
		if (type === "compact") await compact.promise;
	});

	dispatch('{"type":"compact"}');
	dispatch('{"type":"extension_ui_response","id":"ui-1","value":true}');
	dispatch('{"type":"engine_custom_input","componentId":"ui-2","requestId":1,"data":"escape"}');
	await sleep(0);

	assert.deepEqual(handled, ["compact", "extension_ui_response", "engine_custom_input"]);
	compact.resolve();
});

test("only validated cancellation and host-control frames bypass the ordinary lane", () => {
	for (const type of [
		"abort",
		"abort_compaction",
		"abort_retry",
		"abort_bash",
		"pause_queued_messages",
		"resume_queued_messages",
		"clear_queue",
	]) {
		assert.equal(isConcurrentRpcControlLine(JSON.stringify({ type })), true, type);
	}

	assert.equal(isConcurrentRpcControlLine('{"type":"extension_ui_response","id":"ui-1","cancelled":true}'), true);
	assert.equal(
		isConcurrentRpcControlLine('{"type":"engine_custom_input","componentId":"ui-1","requestId":1,"data":"escape"}'),
		true,
	);

	for (const line of [
		'{"type":"compact"}',
		'{"type":"extension_ui_response"}',
		'{"type":"engine_custom_input","componentId":"ui-1","requestId":1}',
		'{"type":"engine_unknown","componentId":"ui-1"}',
		"not json",
	]) {
		assert.equal(isConcurrentRpcControlLine(line), false, line);
	}
});

test("a command for a subagent shown on the host's screen never holds the host's panel or /tasks", async () => {
	const delivery = deferred();
	const handled: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		handled.push(type);
		if (type === "agent_view_prompt") await delivery.promise;
	});

	dispatch('{"type":"agent_view_prompt","viewId":"v1","message":"steer"}');
	dispatch('{"type":"open_agent_panel"}');
	dispatch('{"type":"set_viewed_agent"}');
	await sleep(0);

	assert.deepEqual(handled, ["agent_view_prompt", "open_agent_panel", "set_viewed_agent"]);
	delivery.resolve();
});

test("a replacement engine says which lost queued messages a store holds while a slow command holds the ordinary lane", async () => {
	const stats = deferred();
	const handled: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		handled.push(type);
		if (type === "get_session_stats") await stats.promise;
	});

	// The host's resync after the restart, then its lookups of the receipts the lost engine left: the main chat's, in the
	// engine's own session, and a subagent's, in that subagent's session file.
	dispatch('{"type":"get_session_stats"}');
	dispatch('{"type":"get_messages"}');
	dispatch('{"type":"find_queued_messages","ids":["r1"],"after":7}');
	dispatch(
		'{"type":"find_queued_messages","ids":["r2"],"after":3,"sessionId":"child-1","sessionFile":"/sessions/child-1.jsonl"}',
	);
	await sleep(0);

	assert.deepEqual(handled, ["get_session_stats", "find_queued_messages", "find_queued_messages"]);
	stats.resolve();
	await sleep(0);
	assert.deepEqual(handled, ["get_session_stats", "find_queued_messages", "find_queued_messages", "get_messages"]);
});

test("a rejected ordinary command drains the next ordinary frame", async () => {
	const compact = deferred();
	const calls: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const type = (JSON.parse(line) as { type: string }).type;
		calls.push(type);
		if (type === "compact") {
			await compact.promise;
			throw new Error("Compaction cancelled");
		}
	});

	dispatch('{"type":"compact"}');
	dispatch('{"type":"get_state"}');
	compact.resolve();
	await sleep(0);
	assert.deepEqual(calls, ["compact", "get_state"]);
});

test("duplicate and late compaction aborts remain independent harmless controls", async () => {
	const compact = deferred();
	const calls: string[] = [];
	const dispatch = createRpcInputScheduler(async (line) => {
		const command = JSON.parse(line) as { id?: string; type: string };
		calls.push(command.id ?? command.type);
		if (command.type === "compact") await compact.promise;
	});

	dispatch('{"id":"compact","type":"compact"}');
	dispatch('{"id":"abort-1","type":"abort_compaction"}');
	dispatch('{"id":"abort-2","type":"abort_compaction"}');
	await sleep(0);
	assert.deepEqual(calls, ["compact", "abort-1", "abort-2"]);

	compact.resolve();
	await sleep(0);
	dispatch('{"id":"abort-late","type":"abort_compaction"}');
	await sleep(0);
	assert.deepEqual(calls, ["compact", "abort-1", "abort-2", "abort-late"]);
});

test("RPC input returns the correlated abort response before compact settles", async () => {
	const compact = deferred();
	const records: RpcOutputRecord[] = [];
	const handleCommand: RpcCommandHandler = async (command) => {
		if (command.type === "compact") {
			await compact.promise;
			throw new Error("Compaction cancelled");
		}
		return createRpcSuccessResponse(command.id, command.type);
	};
	const handleLine = createRpcInputLineHandler({
		output: (record) => records.push(record),
		pendingExtensionRequests: new Map(),
		handleCommand,
		checkShutdownRequested: async () => {},
	});
	const dispatch = createRpcInputScheduler(handleLine);

	dispatch('{"id":"compact-1","type":"compact"}');
	dispatch('{"id":"abort-1","type":"abort_compaction"}');
	await Promise.race([
		(async () => {
			while (records.length === 0) await sleep(1);
		})(),
		sleep(50).then(() => {
			throw new Error("abort_compaction response timed out");
		}),
	]);
	assert.deepEqual(records, [{ id: "abort-1", type: "response", command: "abort_compaction", success: true }]);

	compact.resolve();
	await sleep(0);
	assert.deepEqual(records[1], {
		id: "compact-1",
		type: "response",
		command: "compact",
		success: false,
		error: "Compaction cancelled",
	});
});

test("abort_compaction reaches a resource-ready RPC session and terminates active compaction", async () => {
	let rejectCompaction: ((error: Error) => void) | undefined;
	let abortCalls = 0;
	const session = {
		compact: () =>
			new Promise((_resolve, reject) => {
				rejectCompaction = reject;
			}),
		abortCompaction: () => {
			abortCalls += 1;
			rejectCompaction?.(new Error("Compaction cancelled"));
		},
	};
	const records: RpcOutputRecord[] = [];
	const handleCommand = createRpcCommandHandler({
		runtimeHost: {} as never,
		getSession: () => session as never,
		rebindSession: async () => {},
		output: (record) => records.push(record),
		waitForResources: () => undefined,
	});
	const handleLine = createRpcInputLineHandler({
		output: (record) => records.push(record),
		pendingExtensionRequests: new Map(),
		handleCommand,
		checkShutdownRequested: async () => {},
	});
	const dispatch = createRpcInputScheduler(handleLine);

	dispatch('{"id":"compact-real","type":"compact"}');
	dispatch('{"id":"abort-real","type":"abort_compaction"}');
	await Promise.race([
		(async () => {
			while (records.length < 2) await sleep(1);
		})(),
		sleep(50).then(() => {
			throw new Error("active compaction did not terminate");
		}),
	]);

	assert.equal(abortCalls, 1);
	assert.deepEqual(records, [
		{ id: "abort-real", type: "response", command: "abort_compaction", success: true },
		{ id: "compact-real", type: "response", command: "compact", success: false, error: "Compaction cancelled" },
	]);
});

test("tracks idle state across queued ordinary and concurrent frames and supports cancelling queued work (#6931)", async () => {
	const first = deferred();
	const concurrent = deferred();
	const started: string[] = [];
	let idleNotifications = 0;
	const dispatch = createRpcInputScheduler(
		async (line) => {
			const id = (JSON.parse(line) as { id: string }).id;
			started.push(id);
			if (id === "ord-1") await first.promise;
			if (id === "conc-1") await concurrent.promise;
		},
		{
			onIdle: () => {
				idleNotifications += 1;
			},
		},
	);

	assert.equal(dispatch.isIdle(), true);
	dispatch('{"id":"ord-1","type":"get_state"}');
	dispatch('{"id":"ord-2","type":"get_state"}');
	dispatch('{"id":"conc-1","type":"abort"}');
	assert.equal(dispatch.isIdle(), false);
	assert.deepEqual(started, ["ord-1", "conc-1"]);

	first.resolve();
	await sleep(0);
	assert.deepEqual(started, ["ord-1", "conc-1", "ord-2"]);
	assert.equal(dispatch.isIdle(), false, "concurrent frame is still running");
	assert.equal(idleNotifications, 0);

	concurrent.resolve();
	await sleep(0);
	assert.equal(dispatch.isIdle(), true);
	assert.equal(idleNotifications, 1);

	const blocked = deferred();
	const errors: unknown[] = [];
	const cancelledStarted: string[] = [];
	const cancellable = createRpcInputScheduler(
		async (line) => {
			const id = (JSON.parse(line) as { id: string }).id;
			cancelledStarted.push(id);
			if (id === "fail-1") {
				await blocked.promise;
				throw new Error("write EPIPE");
			}
		},
		{
			onError: (error) => {
				errors.push(error);
				cancellable.cancelQueued();
			},
		},
	);

	cancellable('{"id":"fail-1","type":"get_state"}');
	cancellable('{"id":"skipped-2","type":"get_state"}');
	blocked.resolve();
	await sleep(0);
	assert.deepEqual(cancelledStarted, ["fail-1"]);
	assert.equal(errors.length, 1);
	assert.equal(cancellable.isIdle(), true);
});
