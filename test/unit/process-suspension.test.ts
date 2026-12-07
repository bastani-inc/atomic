import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { test, vi } from "vitest";
import { keptExitedPid } from "../helpers/exited-process.js";
import { createProcessSuspender } from "../helpers/process-suspension.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";

/** Appends one byte to the file it is given every 20 ms, in a synchronous write: nothing is buffered in a pipe. */
const TICK_SCRIPT =
	'const { appendFileSync } = require("node:fs"); setInterval(() => appendFileSync(process.argv[1], "."), 20);';
/** The same ticks, from a process that also reads the stdin pipe its parent gave it, as a journal writer waits for "go". */
const READING_TICK_SCRIPT = `${TICK_SCRIPT} process.stdin.resume();`;
const CONTROLLER_AND_CHILD_TIMEOUT_MS = 60_000;

/**
 * Confirms a suspended ticking process makes no user-mode progress.
 *
 * On POSIX, `suspend` waits for every thread to enter state `T`, so zero additional bytes arrive. On Windows,
 * `NtSuspendProcess` sets every thread's suspend count immediately and queues a kernel APC delivered on return from
 * kernel mode: one `appendFileSync` already inside `NtWriteFile` under heavy I/O load can finish and add at most one
 * byte before the thread parks, after which no further tick can run.
 */
async function assertSuspendedMakesNoProgress(ticks: () => number, waitMs: number): Promise<number> {
	const atSuspend = ticks();
	if (waitMs > 0) await sleep(waitMs);
	const after = ticks();
	if (process.platform !== "win32") {
		assert.equal(after, atSuspend, "a suspended process makes no progress");
		return after;
	}
	assert.ok(
		after - atSuspend <= 1,
		`a suspended process ran more than one in-flight write (${atSuspend} -> ${after})`,
	);
	if (after !== atSuspend) {
		await sleep(200);
		assert.equal(ticks(), after, "a suspended process makes no further progress after an in-flight write settles");
	}
	return after;
}

test(
	"a process reading its stdin pipe is reported suspended as soon as it is suspended (#4383)",
	async () => {
		const directory = makeTempDirectory("process-suspension-");
		const tickFile = join(directory, "ticks");
		const ticks = () => (existsSync(tickFile) ? statSync(tickFile).size : 0);
		const suspender = await createProcessSuspender();
		const child = spawn(process.execPath, ["-e", READING_TICK_SCRIPT, tickFile], {
			stdio: ["pipe", "ignore", "inherit"],
		});
		try {
			const pid = child.pid;
			assert.ok(pid !== undefined);
			while (ticks() < 3) await sleep(20);

			await suspender.suspend(pid);
			assert.equal(await suspender.isSuspended(pid), true, "a suspended process is reported suspended");
			const frozen = await assertSuspendedMakesNoProgress(ticks, 200);

			await suspender.resume(pid);
			while (ticks() < frozen + 3) await sleep(20);
			assert.equal(await suspender.isSuspended(pid), false, "a resumed process is not reported suspended");
		} finally {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGKILL");
			await exited;
			await suspender.close();
			removeTempDirectory(directory);
		}
	},
	CONTROLLER_AND_CHILD_TIMEOUT_MS,
);

test.runIf(process.platform === "win32")(
	"on Windows, an in-flight kernel write can finish while suspended, and no user-mode code runs until resumed (#4383)",
	async () => {
		const directory = makeTempDirectory("process-suspension-inflight-");
		const afterWriteFile = join(directory, "after-write");
		// Larger than both Node's stream buffer and the Windows pipe buffer so writeSync stays in kernel NtWriteFile
		// until the parent starts reading stdout.
		const payloadBytes = 512 * 1024;
		const script = [
			'const fs = require("node:fs");',
			`fs.writeSync(1, Buffer.alloc(${payloadBytes}, 46));`,
			'fs.writeFileSync(process.argv[1], "ran");',
		].join(" ");
		let suspender: Awaited<ReturnType<typeof createProcessSuspender>> | undefined;
		let child: ReturnType<typeof spawn> | undefined;
		let closed: Promise<{ kind: "close" | "error"; detail: string }> | undefined;
		try {
			suspender = await createProcessSuspender();
			const spawned = spawn(process.execPath, ["-e", script, afterWriteFile], {
				stdio: ["pipe", "pipe", "inherit"],
			});
			child = spawned;
			closed = new Promise<{ kind: "close" | "error"; detail: string }>((resolve) => {
				spawned.once("close", (code, signal) =>
					resolve({ kind: "close", detail: `code=${code} signal=${signal}` }),
				);
				spawned.once("error", (error) => resolve({ kind: "error", detail: error.message }));
			});
			const pid = spawned.pid;
			assert.ok(pid !== undefined);
			// Wait until buffered bytes actually arrive (ignoring EOF readable events with readableLength === 0) so the
			// child is confirmed inside writeSync and cannot have exited early before suspend(pid).
			let onReadable: (() => void) | undefined;
			const ready = new Promise<"ready">((resolve) => {
				onReadable = () => {
					if (spawned.stdout.readableLength > 0) {
						spawned.stdout.off("readable", onReadable!);
						resolve("ready");
					}
				};
				spawned.stdout.on("readable", onReadable);
				onReadable();
			});
			const startOutcome = await Promise.race([
				ready,
				closed.then((end) => `ended:${end.kind}:${end.detail}` as const),
				sleep(5_000).then(() => "timeout" as const),
			]);
			if (onReadable !== undefined) spawned.stdout.off("readable", onReadable);
			assert.equal(startOutcome, "ready", `child did not enter blocking pipe write (${startOutcome})`);
			assert.ok(spawned.stdout.readableLength > 0, "stdout had no buffered bytes from the blocking write");

			await suspender.suspend(pid);
			assert.equal(await suspender.isSuspended(pid), true, "a suspended process is reported suspended");

			let received = 0;
			const drained = new Promise<void>((resolve) => {
				spawned.stdout.on("data", (chunk: Buffer) => {
					received += chunk.length;
					if (received >= payloadBytes) resolve();
				});
			});
			await Promise.race([
				drained,
				closed.then((end) => assert.fail(`child ended before pipe drained (${end.kind}: ${end.detail})`)),
				sleep(5_000).then(() =>
					assert.fail(`in-flight pipe write only delivered ${received}/${payloadBytes} bytes`),
				),
			]);
			await sleep(200);
			assert.equal(
				existsSync(afterWriteFile),
				false,
				"user-mode code ran after the in-flight kernel write while still suspended",
			);

			await suspender.resume(pid);
			const deadline = Date.now() + 5_000;
			while (!existsSync(afterWriteFile) && Date.now() < deadline) await sleep(20);
			assert.equal(existsSync(afterWriteFile), true, "the resumed process did not continue after its write");
		} finally {
			if (child !== undefined) {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				child.stdout?.destroy();
				await closed;
			}
			if (suspender !== undefined) await suspender.close();
			removeTempDirectory(directory);
		}
	},
	CONTROLLER_AND_CHILD_TIMEOUT_MS,
);

test.skipIf(process.platform === "win32")(
	"on POSIX, suspend resolves only once the process is stopped, when the stop lands after the signal is sent (#4383)",
	async () => {
		const suspender = await createProcessSuspender();
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 20)"], { stdio: "ignore" });
		// SIGSTOP stops a process only once it is next scheduled; on a loaded host that can come after `ps` looks.
		const kill = process.kill.bind(process);
		let delayedStop: ReturnType<typeof setTimeout> | undefined;
		const lateStop = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (signal !== "SIGSTOP") return kill(pid, signal);
			delayedStop = setTimeout(() => kill(pid, signal), 150);
			return true;
		});
		try {
			const pid = child.pid;
			assert.ok(pid !== undefined);
			await suspender.suspend(pid);
			assert.equal(await suspender.isSuspended(pid), true, "a suspended process is reported suspended");
		} finally {
			// A failure before the delayed stop landed must not leave it to signal the child after it is gone.
			clearTimeout(delayedStop);
			lateStop.mockRestore();
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGKILL");
			await exited;
			await suspender.close();
		}
	},
	CONTROLLER_AND_CHILD_TIMEOUT_MS,
);

test.each([true, false])(
	"a suspended process stops until resumed and exits during cleanup, resume=%s (#4313)",
	async (resumeBeforeCleanup) => {
		const directory = makeTempDirectory("process-suspension-");
		const tickFile = join(directory, "ticks");
		const ticks = () => (existsSync(tickFile) ? statSync(tickFile).size : 0);
		const suspender = await createProcessSuspender();
		const child = spawn(process.execPath, ["-e", TICK_SCRIPT, tickFile], { stdio: ["ignore", "ignore", "inherit"] });
		try {
			const pid = child.pid;
			assert.ok(pid !== undefined);
			while (ticks() < 3) await sleep(20);
			assert.equal(await suspender.isSuspended(pid), false, "a running process is not reported suspended");

			await suspender.suspend(pid);
			while (!(await suspender.isSuspended(pid))) await sleep(20);
			assert.equal(await suspender.isSuspended(pid), true, "a suspended process stays suspended");
			const frozen = await assertSuspendedMakesNoProgress(ticks, 200);

			if (resumeBeforeCleanup) {
				await suspender.resume(pid);
				while (ticks() < frozen + 3) await sleep(20);
				assert.equal(await suspender.isSuspended(pid), false, "a resumed process is not reported suspended");
			}
		} finally {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGKILL");
			await exited;
			await suspender.close();
			removeTempDirectory(directory);
		}
	},
	CONTROLLER_AND_CHILD_TIMEOUT_MS,
);

test(
	"suspending a process that does not exist rejects (#4313)",
	async () => {
		const unassignedPid = process.platform === "win32" ? 0xffff_fffc : 0x7fff_ffff;
		const suspender = await createProcessSuspender();
		try {
			await assert.rejects(
				suspender.suspend(unassignedPid),
				process.platform === "win32" ? /OpenProcess failed/ : { code: "ESRCH" },
			);
		} finally {
			await suspender.close();
		}
	},
	CONTROLLER_AND_CHILD_TIMEOUT_MS,
);

test(
	"suspending an exited process whose pid cannot be reused rejects (#4313)",
	async () => {
		const suspender = await createProcessSuspender();
		try {
			const exited = await keptExitedPid();
			try {
				await assert.rejects(suspender.suspend(exited.pid));
			} finally {
				await exited.release();
			}
		} finally {
			await suspender.close();
		}
	},
	CONTROLLER_AND_CHILD_TIMEOUT_MS,
);
