import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { bunExecutable, readStreamText, spawnProcess, writeFileEnsuringDir } from "../../../test/helpers/runtime.js";
import { isSessionLoadEvent } from "../src/core/session-load-events.js";
import {
	type AgentSessionEvent,
	createAgentSession,
	createAgentSessionRuntime,
	RpcClient,
	type RpcCommand,
	type RpcSessionLoadEvent,
	type SessionLoadEvent,
	SessionManager,
	subscribeToSessionLoads,
} from "../src/index.js";
import { createRpcCommandHandler } from "../src/modes/rpc/rpc-command-handler.js";
import { useResumeEntryPointsFixture } from "./resume-entry-points-helpers.js";

const fixture = useResumeEntryPointsFixture();
const started = { type: "session_load_started" } as const;
const finished = { type: "session_load_finished", cancelled: false } as const;
const cancelled = { type: "session_load_finished", cancelled: true } as const;
const reading = { type: "session_load_progress", message: "Reading session history" } as const;
const oneEntry = { type: "session_load_progress", message: "Reading 1 history entry", historyEntries: 1 } as const;
const preparing = { type: "session_load_progress", message: "Preparing session" } as const;
const reloading = { type: "session_load_progress", message: "Reloading session" } as const;
const readOne = [started, reading, oneEntry, preparing, finished];
const failed = (message: string) => ({ type: "session_load_failed", message }) as const;

function state({ loadId: _loadId, target: _target, id: _id, ...event }: RpcSessionLoadEvent) {
	return event;
}

function assertDone(events: readonly SessionLoadEvent[], end: ReturnType<typeof state> = finished): void {
	assert.deepEqual(events[0] && state(events[0]), started);
	const last = events.at(-1);
	assert.deepEqual(last && state(last), end);
	assert.ok(events.slice(1, -1).every(({ type }) => type === "session_load_progress"));
	assert.ok(events[0]?.loadId);
	assert.ok(events[0]?.target);
	assert.ok(events.every(({ loadId, target }) => loadId === events[0]?.loadId && target === events[0]?.target));
}

function watch(owner: { subscribe(listener: (event: AgentSessionEvent) => void): () => void }) {
	const events: SessionLoadEvent[] = [];
	const stop = owner.subscribe((event) => {
		if (isSessionLoadEvent(event)) events.push(event);
	});
	fixture.cleanups.push(stop);
	return events;
}

function rpcClient(runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>>) {
	const events: RpcSessionLoadEvent[] = [];
	const handle = createRpcCommandHandler({
		runtimeHost: runtime,
		getSession: () => runtime.session,
		rebindSession: async () => {},
		output: (record) => {
			if ("type" in record && typeof record.type === "string" && record.type.startsWith("session_load_")) {
				events.push(record as RpcSessionLoadEvent);
			}
		},
	});
	return { events, handle: (command: RpcCommand) => handle({ ...command, id: "load-42" }) };
}

async function setup(suffix = "sdk") {
	let cancel = false;
	const agentDir = fixture.sandbox.path(`agent-${suffix}`);
	const { runtime, createRuntime } = await fixture.runtimeOn(agentDir, {}, true, (atomic) => {
		atomic.on("session_before_switch", () => (cancel ? { cancel: true } : undefined));
		atomic.on("session_before_fork", () => (cancel ? { cancel: true } : undefined));
	});
	const store = runtime.session.sessionManager.getSessionStore();
	const target = await SessionManager.create(store, runtime.cwd);
	await target.appendMessage({ role: "user", content: "A saved message", timestamp: Date.now() });
	await runtime.session.sessionManager.appendMessage({ role: "user", content: "First", timestamp: 1 });
	const forkEntry = await runtime.session.sessionManager.appendMessage({
		role: "user",
		content: "Second",
		timestamp: 2,
	});
	const sourcePath = fixture.sandbox.path(`import-${suffix}.jsonl`);
	const timestamp = new Date(0).toISOString();
	await writeFileEnsuringDir(
		sourcePath,
		`${[
			{ type: "session", id: `imported-${suffix}`, version: 4, createdAt: timestamp, cwd: runtime.cwd },
			{
				type: "message",
				id: "imported-first",
				parentId: null,
				timestamp,
				message: { role: "user", content: "Imported message", timestamp: 0 },
			},
		]
			.map((row) => JSON.stringify(row))
			.join("\n")}\n`,
	);
	return {
		runtime,
		createRuntime,
		target,
		agentDir,
		sourcePath,
		forkEntry,
		block() {
			cancel = true;
		},
	};
}

type Setup = Awaited<ReturnType<typeof setup>>;
const sdkOperations = {
	new_session: ({ runtime }: Setup) => runtime.newSession(),
	switch_session: ({ runtime, target }: Setup) => runtime.switchSession(target.getSessionId()),
	fork: ({ runtime, forkEntry }: Setup) => runtime.fork(forkEntry),
	clone: ({ runtime, forkEntry }: Setup) => runtime.fork(forkEntry, { position: "at" }),
	import_session: ({ runtime, sourcePath }: Setup) => runtime.importFromJsonl(sourcePath),
	reload: ({ runtime }: Setup) => runtime.session.reload(),
};

function command(type: keyof typeof sdkOperations, { target, sourcePath, forkEntry }: Setup): RpcCommand {
	switch (type) {
		case "new_session":
		case "clone":
		case "reload":
			return { type };
		case "switch_session":
			return { type, sessionId: target.getSessionId() };
		case "fork":
			return { type, entryId: forkEntry };
		case "import_session":
			return { type, inputPath: sourcePath };
	}
}

for (const path of ["new_session", "switch_session", "fork", "clone", "import_session", "reload"] as const) {
	test(`${path} reports one completed load with matching SDK and RPC phases by default (#6877)`, async () => {
		const sdk = await setup();
		const peer = await setup("rpc");
		const events = watch(sdk.runtime);
		events.length = 0; // This subscriber also received the initial open.
		if (path === "switch_session") {
			const tui: string[] = [];
			await sdk.runtime.switchSession(sdk.target.getSessionId(), { onProgress: (message) => tui.push(message) });
			assert.deepEqual(tui, [reading.message, oneEntry.message, preparing.message]);
		} else await sdkOperations[path](sdk);
		const rpc = rpcClient(peer.runtime);
		assert.ok((await rpc.handle(command(path, peer)))?.success);
		assertDone(events);
		assertDone(rpc.events);
		assert.ok(rpc.events.every(({ id }) => id === "load-42"));
		assert.deepEqual(rpc.events.map(state), events.map(state));
		if (path === "switch_session") assert.deepEqual(events.map(state), readOne);
		if (path === "reload") assert.deepEqual(events.map(state), [started, reloading, finished]);
	});
}

for (const path of ["new_session", "switch_session", "fork", "clone", "import_session"] as const) {
	test(`${path} cancellation finishes once without failure in the SDK and RPC (#6877)`, async () => {
		const data = await setup();
		data.block();
		const events = watch(data.runtime);
		events.length = 0;
		assert.equal((await sdkOperations[path](data)).cancelled, true);
		const rpc = rpcClient(data.runtime);
		assert.ok((await rpc.handle(command(path, data)))?.success);
		assertDone(events, cancelled);
		assert.deepEqual(rpc.events.map(state), events.map(state));
	});

	test(`${path} reports a failure for a closed runtime without changing the original rejection (#6877)`, async () => {
		const data = await setup();
		const events = watch(data.runtime);
		await data.runtime.dispose();
		events.length = 0;
		await assert.rejects(sdkOperations[path](data), /Session is closed/);
		const rpc = rpcClient(data.runtime);
		await assert.rejects(rpc.handle(command(path, data)), /Session is closed/);
		assertDone(events, failed("Session is closed"));
		assert.deepEqual(rpc.events.map(state), events.map(state));
	});
}

test("the original session and its runtime both report a reload failure while another reload is running (#6877)", async () => {
	const { runtime } = await setup();
	const runtimeEvents = watch(runtime);
	const sessionEvents = watch(runtime.session);
	runtimeEvents.length = 0;
	const waiting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const first = runtime.session.reload({
		beforeSessionStart: async () => {
			waiting.resolve();
			await release.promise;
		},
	});
	try {
		await waiting.promise;
		await assert.rejects(runtime.session.reload(), /SessionClosed/);
		const retryId = sessionEvents.at(-1)?.loadId;
		assert.ok(retryId);
		assert.notEqual(retryId, sessionEvents[0]?.loadId);
		const retry = sessionEvents.filter(({ loadId }) => loadId === retryId);
		assertDone(retry, failed("SessionClosed"));
		assert.deepEqual(runtimeEvents, sessionEvents);
		const rpc = rpcClient(runtime);
		await assert.rejects(rpc.handle({ type: "reload" }), /SessionClosed/);
		assert.deepEqual(rpc.events.map(state), retry.map(state));
	} finally {
		release.resolve();
		await first;
	}
});

test("concurrent SDK opens have distinct ids and the successful one replays to its runtime (#6877)", async () => {
	const { runtime, createRuntime, target, agentDir } = await setup();
	const other = await SessionManager.create(runtime.session.sessionManager.getSessionStore(), runtime.cwd);
	const seen: SessionLoadEvent[] = [];
	const stop = subscribeToSessionLoads((event) => seen.push(event));
	const bad = createAgentSessionRuntime(
		async () => {
			throw new Error("storage went offline");
		},
		{
			cwd: runtime.cwd,
			agentDir,
			sessionManager: other,
		},
	);
	const good = createAgentSessionRuntime(createRuntime, { cwd: runtime.cwd, agentDir, sessionManager: target });
	try {
		await assert.rejects(bad, /storage went offline/);
		const opened = await good;
		fixture.cleanups.unshift(() => opened.dispose());
		const one = seen.filter(({ target: id }) => id === target.getSessionId());
		const two = seen.filter(({ target: id }) => id === other.getSessionId());
		assertDone(one);
		assertDone(two, failed("storage went offline"));
		assert.notEqual(one[0]?.loadId, two[0]?.loadId);
		assert.deepEqual(watch(opened), one);
	} finally {
		stop();
	}
});

test("SDK session creation publishes an initial open outcome even when it fails before a session exists (#6877)", async () => {
	const { agentDir, runtime } = await setup();
	const events: SessionLoadEvent[] = [];
	const stop = subscribeToSessionLoads((event) => events.push(event));
	try {
		const opts = { cwd: runtime.cwd, agentDir, storage: { memory: true } } as const;
		const { session } = await createAgentSession(opts);
		try {
			assertDone(events);
			assert.deepEqual(watch(session), events);
		} finally {
			await session.dispose();
		}
		events.length = 0;
		await assert.rejects(createAgentSession({ ...opts, snapshots: { maxFileBytes: 0 } }), /positive integer/);
		const last = events.at(-1);
		assert.ok(last?.type === "session_load_failed");
		assert.match(last.message, /positive integer/);
		assertDone(events, state(last));
	} finally {
		stop();
	}
});

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const invocation = ({ runtime, agentDir }: Setup) => ({
	cwd: runtime.cwd,
	env: { ...process.env, ATOMIC_CODING_AGENT_DIR: agentDir },
	args: [
		"--offline",
		"--approve",
		"--no-mcp",
		"--model",
		"openai/gpt-4o",
		"--api-key",
		"fixture",
		"--session-store",
		runtime.session.sessionManager.getSessionStore().descriptor.location,
	],
});

test("RpcClient receives startup and command loads on its ordinary event stream (#6877)", async () => {
	const data = await setup();
	const client = new RpcClient({ cliPath: cli, runtimeExecutable: bunExecutable(), ...invocation(data) });
	const received: RpcSessionLoadEvent[] = [];
	client.onEvent((event) => {
		if (isSessionLoadEvent(event)) received.push(event);
	});
	await client.start();
	try {
		await client.getState(); // RPC startup records precede the first command response, not necessarily process spawn.
		assertDone(received);
		assert.ok(received.every(({ id }) => id === undefined));
		received.length = 0;
		await client.switchSession(data.target.getSessionId());
		const requestId = received[0]?.id;
		assert.ok(requestId);
		assert.ok(received.every(({ id }) => id === requestId));
		assert.deepEqual(received.map(state), readOne);
		received.length = 0;
		await client.reload();
		assertDone(received);
		assert.notEqual(received[0]?.id, requestId);
		assert.deepEqual(received.map(state), [started, reloading, finished]);
	} finally {
		await client.stop();
	}
});

test("JSON startup writes a load lifecycle before the session header, or reports the existing failure (#6877)", async () => {
	const data = await setup();
	const { cwd, env, args } = invocation(data);
	async function run(id: string) {
		const child = spawnProcess([bunExecutable(), cli, "--mode", "json", ...args, "--session", id], {
			cwd,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			readStreamText(child.stdout),
			readStreamText(child.stderr),
		]);
		const records = stdout
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { type: string });
		return { code, records, stderr };
	}
	const id = data.target.getSessionId();
	const open = await run(id);
	assert.equal(open.code, 0, open.stderr);
	const events = open.records.filter(isSessionLoadEvent);
	assertDone(events);
	assert.equal(events[0]?.target, id);
	assert.deepEqual(events.slice(1, 3).map(state), [reading, oneEntry]);
	assert.equal(open.records[events.length]?.type, "session");
	const refusal = await run("missing-fixture");
	assert.equal(refusal.code, 1, refusal.stderr);
	assert.match(refusal.stderr, /No session found/);
	const failure = refusal.records.filter(isSessionLoadEvent);
	const last = failure.at(-1);
	assert.ok(last?.type === "session_load_failed");
	assert.match(last.message, /No session found/);
	assertDone(failure, state(last));
});
