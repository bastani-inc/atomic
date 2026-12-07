import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { ENGINE_SHUTDOWN_GRACE_MS } from "../src/modes/rpc/rpc-client-process.js";
import {
	POLL_MS,
	platform,
	readRecord,
	realTmpdir,
	savedTempEnv,
	startEngine,
	stopOnWindows,
	TEMP_ENV_KEYS,
	tempDirs,
} from "./rpc-client-engine-processes.js";

/** After the grace period: the guardian's window and the wait for a killed engine's exit, after which stop throws. */
const ESCALATION_BOUND_MS = 500 + 5_000;
afterEach(() => {
	Object.defineProperty(process, "platform", platform);
	for (const [key, value] of savedTempEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("RpcClient graceful engine stop on Windows", () => {
	test("a quit ends an engine whose shutdown hangs within the bound (#6075)", async () => {
		const { client, record } = startEngine("hangs-in-shutdown");
		await client.start();

		const elapsedMs = await stopOnWindows(client, { graceful: true });

		assert.equal(readRecord(record), "shutdown started\n");
		assert.ok(elapsedMs >= ENGINE_SHUTDOWN_GRACE_MS, `stop took ${elapsedMs} ms`);
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS + ESCALATION_BOUND_MS, `stop took ${elapsedMs} ms`);
	});

	test("a quit ends an engine whose shutdown hangs when its guardian cannot be told to stop (#6075)", async () => {
		// The guardian's stop file lives in the temporary directory the client saw at start; remove that directory.
		const temporary = mkdtempSync(join(realTmpdir, "atomic-graceful-engine-stop-tmp-"));
		tempDirs.push(temporary);
		for (const key of TEMP_ENV_KEYS) process.env[key] = temporary;
		const { client, record } = startEngine("hangs-in-shutdown");
		await client.start();
		rmSync(temporary, { recursive: true, force: true });

		const elapsedMs = await stopOnWindows(client, { graceful: true });

		assert.equal(readRecord(record), "shutdown started\n");
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS + ESCALATION_BOUND_MS, `stop took ${elapsedMs} ms`);
	});

	// A FIFO with no reader holds the write that creates the guardian's stop file, as a stalled disk would.
	test.skipIf(process.platform === "win32")(
		"a quit returns once the engine is ended while the guardian's stop file is still being written (#6075)",
		async () => {
			const temporary = mkdtempSync(join(realTmpdir, "atomic-graceful-engine-stop-tmp-"));
			tempDirs.push(temporary);
			for (const key of TEMP_ENV_KEYS) process.env[key] = temporary;
			const { client, record, started } = startEngine("hangs-in-shutdown");
			await client.start();
			const stopFile = readFileSync(started, "utf8");
			assert.equal(spawnSync("mkfifo", [stopFile]).status, 0);
			let reader: number | undefined;
			try {
				const elapsedMs = await stopOnWindows(client, { graceful: true });

				assert.equal(readRecord(record), "shutdown started\n");
				assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS + ESCALATION_BOUND_MS, `stop took ${elapsedMs} ms`);
				// Let the write finish: the stop file is then removed.
				reader = openSync(stopFile, constants.O_RDONLY | constants.O_NONBLOCK);
				const deadline = performance.now() + ESCALATION_BOUND_MS;
				while (existsSync(stopFile) && performance.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, POLL_MS));
				}
				assert.equal(existsSync(stopFile), false, "the stop file is removed once its write settles");
			} finally {
				reader ??= existsSync(stopFile) ? openSync(stopFile, constants.O_RDONLY | constants.O_NONBLOCK) : undefined;
				if (reader !== undefined) closeSync(reader);
			}
		},
	);
});

// A signal ends a child on Windows, so an engine there cannot outlast its grace period by ignoring SIGTERM.
describe.skipIf(process.platform === "win32")("RpcClient engine stop on Linux and macOS", () => {
	/** A temporary directory whose removal makes the guardian's stop file impossible to write. */
	function useRemovableTemporaryDirectory(): string {
		const temporary = mkdtempSync(join(realTmpdir, "atomic-engine-stop-tmp-"));
		tempDirs.push(temporary);
		for (const key of TEMP_ENV_KEYS) process.env[key] = temporary;
		return temporary;
	}

	test("a stop ends an engine that outlasts its grace period when the guardian's stop file cannot be written (#6115)", async () => {
		const temporary = useRemovableTemporaryDirectory();
		const { client, record } = startEngine("ignores-sigterm");
		await client.start();
		rmSync(temporary, { recursive: true, force: true });

		const startedAt = performance.now();
		await client.stop();
		const elapsedMs = performance.now() - startedAt;

		assert.equal(readRecord(record), "SIGTERM ignored\n");
		assert.ok(elapsedMs < ENGINE_SHUTDOWN_GRACE_MS + ESCALATION_BOUND_MS, `stop took ${elapsedMs} ms`);
	});

	// A FIFO with no reader holds the write that creates the guardian's stop file, as a stalled disk would.
	test("a stop is not held by a stop file that is still being written, which is removed once written (#6115)", async () => {
		useRemovableTemporaryDirectory();
		const { client, record, started } = startEngine("ignores-sigterm");
		await client.start();
		const stopFile = readFileSync(started, "utf8");
		assert.equal(spawnSync("mkfifo", [stopFile]).status, 0);
		let reader: number | undefined;
		try {
			const stopping = client.stop().then(() => "stopped" as const);
			const outcome = await Promise.race([
				stopping,
				new Promise<"held">((resolve) =>
					setTimeout(() => resolve("held"), ENGINE_SHUTDOWN_GRACE_MS + ESCALATION_BOUND_MS),
				),
			]);

			assert.equal(outcome, "stopped", "the stop waited on the stop file's write");
			assert.equal(readRecord(record), "SIGTERM ignored\n");
			// Let the write finish: the stop file is then removed.
			reader = openSync(stopFile, constants.O_RDONLY | constants.O_NONBLOCK);
			const deadline = performance.now() + ESCALATION_BOUND_MS;
			while (existsSync(stopFile) && performance.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, POLL_MS));
			}
			assert.equal(existsSync(stopFile), false, "the stop file is removed once its write settles");
		} finally {
			reader ??= existsSync(stopFile) ? openSync(stopFile, constants.O_RDONLY | constants.O_NONBLOCK) : undefined;
			if (reader !== undefined) closeSync(reader);
		}
	});
});
