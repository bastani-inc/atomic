import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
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

async function runCloseAbortScenario(abortReason: unknown, checkRejection: (error: unknown) => boolean): Promise<void> {
	const gateToken = randomBytes(16).toString("hex");
	let childClosed = false;
	let gateConn: Socket | undefined;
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
			if (gateConn === conn) return;
			buf += String(chunk);
			const lineEnd = buf.indexOf("\n");
			if (lineEnd === -1) {
				if (buf.length > gateToken.length + 1) conn.destroy();
				return;
			}
			if (gateConn === undefined && buf.slice(0, lineEnd).trim() === gateToken) {
				gateConn = conn;
				resolveGateReady();
			} else {
				conn.destroy();
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	cleanups.push(async () => {
		for (const conn of openSockets) conn.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const controller = new AbortController();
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
		'const s = net.connect(Number(process.argv[1]), "127.0.0.1", () => s.write(process.argv[2] + "\\n"));',
		's.on("end", () => process.exit(0));',
		's.on("close", () => process.exit(0));',
		's.on("error", () => process.exit(0));',
		"setTimeout(() => process.exit(0), 30_000).unref();",
	].join(" ");
	const parentCode = [
		'const { spawn } = require("node:child_process");',
		'const g = spawn(process.execPath, ["-e", process.argv[1], process.argv[2], process.argv[3]], { stdio: ["ignore", "inherit", "inherit"], detached: true });',
		"g.unref();",
		"process.exit(0);",
	].join(" ");

	const running = runCommandAsync(process.execPath, ["-e", parentCode, grandchildCode, String(port), gateToken], {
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

	controller.abort(abortReason);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(childClosed, false);
	assert.equal(settledBeforeRelease, false);

	gateConn?.end();

	await assert.rejects(running, checkRejection);
	assert.equal(childClosed, true);
}

describe("runCommandAsync abort settling", () => {
	test('rejects with Error("Aborted") when aborted with null while the command is running', async () => {
		const controller = new AbortController();
		let resolveSpawned!: () => void;
		let rejectSpawned!: (error: Error) => void;
		const spawned = new Promise<void>((resolve, reject) => {
			resolveSpawned = resolve;
			rejectSpawned = reject;
		});
		onSpawn.fn = (child) => {
			onSpawn.fn = undefined;
			child.once("spawn", () => resolveSpawned());
			child.once("error", (err) => rejectSpawned(err));
		};

		const running = runCommandAsync(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
			signal: controller.signal,
		});
		try {
			await spawned;
			controller.abort(null);
			await assert.rejects(running, (error) => error instanceof Error && error.message === "Aborted");
		} finally {
			if (!controller.signal.aborted) controller.abort(null);
			await running.catch(() => {});
		}
	});
});

describe.skipIf(process.platform === "win32")("runCommandAsync close-handler cancellation guard", () => {
	test("rejects with the caller's abort reason at close when an earlier abort listener stops propagation after child exit", async () => {
		const reason = new Error("stopped between exit and close");
		await runCloseAbortScenario(reason, (error) => error === reason);
	});

	test('rejects with Error("Aborted") at close when aborted with null after child exit while an earlier listener stops propagation', async () => {
		await runCloseAbortScenario(null, (error) => error instanceof Error && error.message === "Aborted");
	});
});
