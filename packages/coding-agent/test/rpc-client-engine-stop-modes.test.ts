import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { afterEach, describe, test } from "vitest";
import { ENGINE_SHUTDOWN_GRACE_MS } from "../src/modes/rpc/rpc-client-process.js";
import {
	POLL_MS,
	platform,
	readRecord,
	savedTempEnv,
	startEngine,
	stopOnWindows,
	tempDirs,
} from "./rpc-client-engine-processes.js";

afterEach(() => {
	Object.defineProperty(process, "platform", platform);
	for (const [key, value] of savedTempEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("RpcClient graceful engine stop on Windows", () => {
	test("a quit lets a ready engine run its shutdown before it exits (#6075)", async () => {
		const { client, record } = startEngine("shuts-down");
		await client.start();

		const elapsedMs = await stopOnWindows(client, { graceful: true });

		assert.equal(readRecord(record), "shutdown started\nshutdown finished\n");
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS, `stop took ${elapsedMs} ms`);
	});

	test("a quit ends an engine that says its shutdown is complete without waiting for its exit (#6075)", async () => {
		const { client, record } = startEngine("reports-then-lingers");
		await client.start();

		const elapsedMs = await stopOnWindows(client, { graceful: true });

		assert.equal(readRecord(record), "shutdown started\nshutdown finished\n");
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS, `stop took ${elapsedMs} ms`);
	});

	test("a stop that is not a quit still ends the engine at once (#6075)", async () => {
		const { client, record } = startEngine("shuts-down");
		await client.start();

		const elapsedMs = await stopOnWindows(client);

		assert.equal(readRecord(record), "", "the engine was ended without running its shutdown");
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS, `stop took ${elapsedMs} ms`);
	});

	test("a quit before the engine is ready ends it at once (#6075)", async () => {
		const { client, record, started } = startEngine("never-ready");
		const starting = client.start();
		starting.catch(() => {});
		while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, POLL_MS));

		const elapsedMs = await stopOnWindows(client, { graceful: true });

		await assert.rejects(starting);
		assert.equal(readRecord(record), "", "the engine was ended without being asked to shut down");
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS, `stop took ${elapsedMs} ms`);
	});

	test("a stop because the console was closed lets a ready engine run its shutdown before it exits", async () => {
		const { client, record } = startEngine("shuts-down");
		await client.start();

		const elapsedMs = await stopOnWindows(client, { hostSignaled: true });

		assert.equal(readRecord(record), "shutdown started\nshutdown finished\n");
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS, `stop took ${elapsedMs} ms`);
	});

	test("a stop because the console was closed ends an engine that is not ready yet at once", async () => {
		const { client, record, started } = startEngine("never-ready");
		const starting = client.start();
		starting.catch(() => {});
		while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, POLL_MS));

		const elapsedMs = await stopOnWindows(client, { hostSignaled: true });

		await assert.rejects(starting);
		assert.equal(readRecord(record), "", "the engine was ended without being asked to shut down");
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS, `stop took ${elapsedMs} ms`);
	});

	test("an engine whose console is closed while a quit stops it still tells the host", async () => {
		const { client } = startEngine("console-closes-in-shutdown");
		await client.start();
		const messages: string[] = [];
		client.onInteractiveEngineMessage((message) => messages.push(message.type));

		await stopOnWindows(client, { graceful: true });

		assert.ok(messages.includes("engine_console_closed"), JSON.stringify(messages));
	});
});

describe.skipIf(process.platform === "win32")("RpcClient engine stop on Linux and macOS", () => {
	test("a stop because the host was signalled asks a ready engine with SIGHUP, any other stop with SIGTERM (#6104)", async () => {
		const signalled = startEngine("names-its-signal");
		await signalled.client.start();
		await signalled.client.stop({ hostSignaled: true });
		const other = startEngine("names-its-signal");
		await other.client.start();
		await other.client.stop();

		assert.equal(readRecord(signalled.record), "SIGHUP\n");
		assert.equal(readRecord(other.record), "SIGTERM\n");
	});

	test("an engine a stop is still ending stays the ready engine until it has exited (#6104)", async () => {
		const { client } = startEngine("shuts-down-on-sigterm");
		await client.start();
		const pid = client.getReadyEngineChildPid();
		assert.equal(typeof pid, "number");

		const stopping = client.stop();
		// A closing terminal reports itself while the stop runs: the engine it is ending is still the one to spare.
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(client.getReadyEngineChildPid(), pid);
		await stopping;

		assert.equal(client.getReadyEngineChildPid(), undefined);
	});
});
