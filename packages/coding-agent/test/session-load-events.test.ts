import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { readStreamText, spawnProcess, writeFileEnsuringDir } from "../../../test/helpers/runtime.js";
import {
	createAgentSession,
	createAgentSessionRuntime,
	RpcClient,
	type RpcCommand,
	type RpcSessionLoadEvent,
	type SessionLoadEvent,
	type SessionLoadOptions,
	SessionManager,
} from "../src/index.js";
import { createRpcCommandHandler } from "../src/modes/rpc/rpc-command-handler.js";
import { useResumeEntryPointsFixture } from "./resume-entry-points-helpers.js";

const fixture = useResumeEntryPointsFixture();
const started = { type: "session_load_started" } as const;
const finished = { type: "session_load_finished", cancelled: false } as const;
const reading = { type: "session_load_progress", message: "Reading session history" } as const;
const oneEntry = { type: "session_load_progress", message: "Reading 1 history entry", historyEntries: 1 } as const;

function reads(): { events: SessionLoadEvent[]; options: SessionLoadOptions } {
	const events: SessionLoadEvent[] = [];
	return { events, options: { onLoadEvent: (event) => events.push(event) } };
}

function assertDone(events: readonly SessionLoadEvent[], end: SessionLoadEvent = finished): void {
	assert.deepEqual(events[0], started);
	assert.deepEqual(events.at(-1), end);
	assert.ok(events.slice(1, -1).every(({ type }) => type === "session_load_progress"));
}

function rpcClient(runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>>) {
	const events: SessionLoadEvent[] = [];
	const handle = createRpcCommandHandler({
		runtimeHost: runtime,
		getSession: () => runtime.session,
		rebindSession: async () => {},
		output: (record) => {
			if ("type" in record && typeof record.type === "string" && record.type.startsWith("session_load_")) {
				const { id, ...event } = record as RpcSessionLoadEvent;
				assert.equal(id, "load-42");
				events.push(event);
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
	const first = await runtime.session.sessionManager.appendMessage({ role: "user", content: "First", timestamp: 1 });
	const forkEntry = await runtime.session.sessionManager.appendMessage({
		role: "user",
		content: "Second",
		timestamp: 2,
	});
	assert.ok(first && forkEntry);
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

const sdkOperations = {
	new_session: ({ runtime }: Awaited<ReturnType<typeof setup>>, options: SessionLoadOptions) =>
		runtime.newSession(options),
	switch_session: ({ runtime, target }: Awaited<ReturnType<typeof setup>>, options: SessionLoadOptions) =>
		runtime.switchSession(target.getSessionId(), options),
	fork: ({ runtime, forkEntry }: Awaited<ReturnType<typeof setup>>, options: SessionLoadOptions) =>
		runtime.fork(forkEntry, options),
	clone: ({ runtime, forkEntry }: Awaited<ReturnType<typeof setup>>, options: SessionLoadOptions) =>
		runtime.fork(forkEntry, { position: "at", ...options }),
	import_session: ({ runtime, sourcePath }: Awaited<ReturnType<typeof setup>>, options: SessionLoadOptions) =>
		runtime.importFromJsonl(sourcePath, options),
	reload: ({ runtime }: Awaited<ReturnType<typeof setup>>, options: SessionLoadOptions) =>
		runtime.session.reload(options),
};

function command(
	path: keyof typeof sdkOperations,
	{ target, sourcePath, forkEntry }: Awaited<ReturnType<typeof setup>>,
): RpcCommand {
	const opts = { reportSessionLoad: true } as const;
	switch (path) {
		case "new_session":
		case "clone":
			return { type: path, ...opts };
		case "switch_session":
			return { type: path, sessionId: target.getSessionId(), ...opts };
		case "fork":
			return { type: path, entryId: forkEntry, ...opts };
		case "import_session":
			return { type: path, inputPath: sourcePath, ...opts };
		case "reload":
			return { type: path, ...opts };
	}
}

for (const path of ["new_session", "switch_session", "fork", "clone", "import_session", "reload"] as const) {
	test(`${path} reports one completed load with matching SDK and RPC phases (#6867)`, async () => {
		const sdkData = await setup();
		const rpcData = await setup("rpc");
		const sdk = reads();
		if (path === "switch_session") {
			const tuiPhases: string[] = [];
			await sdkData.runtime.switchSession(sdkData.target.getSessionId(), {
				...sdk.options,
				onProgress: (message) => tuiPhases.push(message),
			});
			assert.deepEqual(tuiPhases, ["Reading session history", "Reading 1 history entry", "Preparing session"]);
		} else {
			await sdkOperations[path](sdkData, sdk.options);
		}
		const rpc = rpcClient(rpcData.runtime);
		assert.ok((await rpc.handle(command(path, rpcData)))?.success);
		assertDone(sdk.events);
		assert.deepEqual(rpc.events, sdk.events);
		if (path === "switch_session") {
			assert.deepEqual(sdk.events, [
				started,
				reading,
				oneEntry,
				{ type: "session_load_progress", message: "Preparing session" },
				finished,
			]);
		}
		if (path === "reload")
			assert.deepEqual(sdk.events, [
				started,
				{ type: "session_load_progress", message: "Reloading session" },
				finished,
			]);
	});

	test(`${path} reports one failure without changing the SDK or RPC error (#6867)`, async () => {
		const data = await setup();
		await data.runtime.dispose();
		const sdk = reads();
		const rpc = rpcClient(data.runtime);
		let message: string | undefined;
		await assert.rejects(sdkOperations[path](data, sdk.options), (error: Error) => {
			message = error.message;
			return true;
		});
		await assert.rejects(rpc.handle(command(path, data)), (error: Error) => error.message === message);
		assert.ok(message);
		assertDone(sdk.events, { type: "session_load_failed", message });
		assert.deepEqual(rpc.events, sdk.events);
	});
}

for (const path of ["new_session", "switch_session", "fork", "clone", "import_session"] as const) {
	test(`${path} cancellation finishes once without failure in the SDK and RPC (#6867)`, async () => {
		const data = await setup();
		data.block();
		const sdk = reads();
		const result = await sdkOperations[path](data, sdk.options);
		assert.equal(result.cancelled, true);
		const rpc = rpcClient(data.runtime);
		assert.ok((await rpc.handle(command(path, data)))?.success);
		assertDone(sdk.events, { type: "session_load_finished", cancelled: true });
		assert.deepEqual(rpc.events, sdk.events);
	});
}

test("SDK startup emits one outcome and observer exceptions do not fail loading (#6867)", async () => {
	const { runtime, createRuntime, target, agentDir } = await setup();
	const stub = { cwd: runtime.cwd, agentDir, sessionManager: target };
	const successful = reads();
	const opened = await createAgentSessionRuntime(createRuntime, {
		...stub,
		onLoadEvent: (ev) => {
			successful.events.push(ev);
			throw new Error("from the display");
		},
	});
	try {
		assert.equal(opened.session.sessionId, target.getSessionId());
		assertDone(successful.events);
	} finally {
		await opened.dispose();
	}
	const failed = reads();
	await assert.rejects(
		createAgentSessionRuntime(
			async () => {
				throw new Error("storage went offline");
			},
			{ ...stub, ...failed.options },
		),
		/storage went offline/,
	);
	assertDone(failed.events, { type: "session_load_failed", message: "storage went offline" });
});

test("rehydrating a saved SDK session reports its history without replacing the current session (#6867)", async () => {
	const { runtime, target } = await setup();
	const current = runtime.session;
	const load = reads();
	const session = await runtime.rehydrate(target.getSessionId(), load.options);
	assert.equal(runtime.session, current);
	assert.equal(session.sessionId, target.getSessionId());
	assertDone(load.events);
	assert.deepEqual(load.events.slice(1, 3), [reading, oneEntry]);
});

test("SDK createAgentSession reports a successful open and a rejected open (#6867)", async () => {
	const { agentDir, runtime } = await setup();
	const opened = reads();
	const { session } = await createAgentSession({
		cwd: runtime.cwd,
		agentDir,
		storage: { memory: true },
		...opened.options,
	});
	try {
		assertDone(opened.events);
	} finally {
		await session.dispose();
	}
	const failed = reads();
	await assert.rejects(
		createAgentSession({
			cwd: runtime.cwd,
			agentDir,
			storage: { memory: true },
			snapshots: { maxFileBytes: 0 },
			...failed.options,
		}),
		/positive integer/,
	);
	const last = failed.events.at(-1);
	assert.ok(last?.type === "session_load_failed");
	assert.match(last.message, /positive integer/);
	assertDone(failed.events, last);
});

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("RpcClient dispatches only opted-in session load events to its typed listener (#6867)", async () => {
	const { runtime, target, agentDir } = await setup();
	const client = new RpcClient({
		cliPath: cli,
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
	const received: RpcSessionLoadEvent[] = [];
	client.onSessionLoadEvent((event) => received.push(event));
	await client.start();
	try {
		await client.switchSession(target.getSessionId(), undefined, undefined, { reportSessionLoad: true });
		const requestId = received[0]?.id;
		assert.ok(requestId);
		assert.ok(received.every(({ id }) => id === requestId));
		assert.deepEqual(
			received.map(({ id: _id, ...event }) => event),
			[started, reading, oneEntry, { type: "session_load_progress", message: "Preparing session" }, finished],
		);
		received.length = 0;
		await client.reload();
		assert.deepEqual(received, []);
	} finally {
		await client.stop();
	}
});

test("CLI load lines agree with SDK phases and existing JSON bytes are unchanged without opt-in (#6867)", async () => {
	const { runtime, target, agentDir } = await setup();
	async function run(id: string, optedIn: boolean) {
		const child = spawnProcess(
			[
				process.execPath,
				cli,
				"--mode",
				"json",
				"--offline",
				"--approve",
				"--no-mcp",
				"--model",
				"openai/gpt-4o",
				"--api-key",
				"fixture",
				"--session-store",
				runtime.session.sessionManager.getSessionStore().descriptor.location,
				"--session",
				id,
				...(optedIn ? ["--session-load-events"] : []),
			],
			{
				cwd: runtime.cwd,
				env: { ...process.env, ATOMIC_CODING_AGENT_DIR: agentDir },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			readStreamText(child.stdout),
			readStreamText(child.stderr),
		]);
		const lines = stdout.split(/(?<=\n)/).filter(Boolean);
		const events: SessionLoadEvent[] = [];
		const ordinary = lines
			.filter((line) => {
				const record = JSON.parse(line);
				if (!record.type.startsWith("session_load_")) return true;
				events.push(record);
				return false;
			})
			.join("");
		return { code, stderr, events, ordinary };
	}
	const id = target.getSessionId();
	const opted = await run(id, true);
	const defaults = await run(id, false);
	assert.equal(defaults.code, 0, defaults.stderr);
	assert.equal(opted.code, 0, opted.stderr);
	assert.deepEqual(defaults.events, []);
	assert.equal(opted.ordinary, defaults.ordinary);
	assertDone(opted.events);
	assert.deepEqual(opted.events.slice(1, 3), [reading, oneEntry]);
	const failure = await run("missing-fixture", true);
	assert.equal(failure.code, 1, failure.stderr);
	assert.match(failure.stderr, /No session found/);
	const last = failure.events.at(-1);
	assert.ok(last?.type === "session_load_failed");
	assert.match(last.message, /No session found/);
	assertDone(failure.events, last);
});
