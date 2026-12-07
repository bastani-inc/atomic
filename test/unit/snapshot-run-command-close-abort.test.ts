import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { afterEach, describe, test, vi } from "vitest";
import { runCommandAsync } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";

const onSpawn = vi.hoisted(() => ({
	fn: undefined as ((child: ChildProcess) => void) | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:child_process")>();
	return {
		...real,
		spawn: (...args: Parameters<typeof real.spawn>) => {
			const child = real.spawn(...args);
			onSpawn.fn?.(child);
			return child;
		},
	};
});

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	onSpawn.fn = undefined;
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe.skipIf(process.platform === "win32")("runCommandAsync close-handler cancellation guard", () => {
	test("rejects with the caller's abort reason at close when an earlier abort listener stops propagation after child exit", async () => {
		let grandchildPid: number | undefined;
		let childClosed = false;
		const openSockets = new Set<Socket>();
		let resolveGateReady!: () => void;
		const gateReady = new Promise<void>((resolve) => {
			resolveGateReady = resolve;
		});

		const server = createServer((conn) => {
			openSockets.add(conn);
			conn.on("close", () => openSockets.delete(conn));
			let buf = "";
			conn.on("data", (chunk) => {
				buf += String(chunk);
				const lineEnd = buf.indexOf("\n");
				if (lineEnd !== -1 && grandchildPid === undefined) {
					const parsed = Number.parseInt(buf.slice(0, lineEnd).trim(), 10);
					if (Number.isSafeInteger(parsed) && parsed > 0) grandchildPid = parsed;
					resolveGateReady();
				}
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		cleanups.push(async () => {
			for (const conn of openSockets) conn.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			if (!childClosed && grandchildPid !== undefined) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		});

		const controller = new AbortController();
		const reason = new Error("stopped between exit and close");
		controller.signal.addEventListener("abort", (event) => {
			event.stopImmediatePropagation();
		});

		let resolveChildExit!: () => void;
		const childExited = new Promise<void>((resolve) => {
			resolveChildExit = resolve;
		});
		let waitingForGate = true;
		let rejectEarly!: (error: Error) => void;
		const earlyFailure = new Promise<never>((_, reject) => {
			rejectEarly = (error) => {
				if (waitingForGate) reject(error);
			};
		});
		earlyFailure.catch(() => {});

		onSpawn.fn = (child) => {
			onSpawn.fn = undefined;
			child.once("error", (err) => rejectEarly(err));
			child.once("exit", () => resolveChildExit());
			child.once("close", () => {
				childClosed = true;
				if (!controller.signal.aborted) {
					rejectEarly(new Error("child closed before abort"));
				}
			});
		};

		const grandchildCode = [
			'const net = require("node:net");',
			'const s = net.connect(Number(process.argv[1]), "127.0.0.1", () => s.write(String(process.pid) + "\\n"));',
			's.on("end", () => process.exit(0));',
			's.on("close", () => process.exit(0));',
			's.on("error", () => process.exit(0));',
			"setTimeout(() => process.exit(0), 30_000).unref();",
		].join(" ");
		const parentCode = [
			'const { spawn } = require("node:child_process");',
			'const g = spawn(process.execPath, ["-e", process.argv[1], process.argv[2]], { stdio: ["ignore", "inherit", "inherit"], detached: true });',
			"g.unref();",
			"process.exit(0);",
		].join(" ");

		const running = runCommandAsync(process.execPath, ["-e", parentCode, grandchildCode, String(port)], {
			signal: controller.signal,
		});
		let settledBeforeRelease = false;
		void running.then(
			() => {
				settledBeforeRelease = true;
			},
			() => {
				settledBeforeRelease = true;
			},
		);

		try {
			await Promise.race([Promise.all([childExited, gateReady]), earlyFailure]);
		} finally {
			waitingForGate = false;
		}
		assert.equal(childClosed, false);
		assert.equal(settledBeforeRelease, false);

		controller.abort(reason);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(childClosed, false);
		assert.equal(settledBeforeRelease, false);

		for (const conn of openSockets) conn.end();

		await assert.rejects(running, (error) => error === reason);
		assert.equal(childClosed, true);
	});
});
