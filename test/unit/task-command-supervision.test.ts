import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as native from "@bastani/atomic-natives";
import { test } from "vitest";
import {
	COMMAND_DETAIL_TAIL_BYTES,
	COMMAND_DISK_OUTPUT_CAP_BYTES,
	COMMAND_FOREGROUND_BUDGET_MS,
	COMMAND_FOREGROUND_SPILL_BYTES,
	COMMAND_LIVE_PREVIEW_BYTES,
	commandSpoolExceedsCap,
} from "../../packages/coding-agent/src/core/tasks/command-output.js";
import { sleep } from "../helpers/runtime.js";

// RFC #2884: the disk cap is 5 GiB, not a signed or unsigned 32-bit byte count.
test("command supervision exposes the selected output and observation limits", () => {
	assert.equal(COMMAND_LIVE_PREVIEW_BYTES, 1048576);
	assert.equal(COMMAND_FOREGROUND_SPILL_BYTES, 8388608);
	assert.equal(COMMAND_DISK_OUTPUT_CAP_BYTES, 5368709120);
	assert.equal(COMMAND_DETAIL_TAIL_BYTES, 8192);
	assert.equal(COMMAND_FOREGROUND_BUDGET_MS, 10000);
});

test("file spool overflow is strictly beyond the real 5 GiB boundary", () => {
	assert.equal(commandSpoolExceedsCap(5368709119n), false);
	assert.equal(commandSpoolExceedsCap(5368709120n), false);
	assert.equal(commandSpoolExceedsCap(5368709121n), true);
	assert.equal(commandSpoolExceedsCap(4294967296n), false);
});

// RFC #2884: admitted input is delivered once; empty bytes do not close stdin.
test.runIf(process.platform !== "win32")(
	"supervised stdin preserves bytes, empty writes, replay, EOF and backpressure",
	async () => {
		const supervisor = new native.TaskSupervisor();
		const scope = { kind: "session" as const, sessionId: crypto.randomUUID() };
		const host = supervisor.bindHostSession(scope);
		const owner = supervisor.openTaskOwner(host, scope);
		assert.ok(owner.ok);
		try {
			const started = await supervisor.startCommandTask(
				owner.value,
				{ kind: "command", command: "cat", terminal: { kind: "pipe" } },
				"stdin",
			);
			assert.ok(started.ok);
			const input = supervisor.taskStdin(started.value);
			assert.ok(input.ok);
			const empty = await supervisor.writeTaskInput(input.value, "empty", { kind: "bytes", bytes: Buffer.alloc(0) });
			assert.deepEqual(empty, { ok: true, value: { operationId: "empty", acceptedBytes: 0, kind: "bytes" } });
			for (const operationId of ["", "\ud800", "\ud801"]) {
				const receipt = await supervisor.writeTaskInput(input.value, operationId, {
					kind: "bytes",
					bytes: Buffer.alloc(0),
				});
				assert.deepEqual(receipt, { ok: true, value: { operationId, acceptedBytes: 0, kind: "bytes" } });
			}
			const data = { kind: "bytes" as const, bytes: Buffer.from(" raw\u0000é\n") };
			const first = await supervisor.writeTaskInput(input.value, "bytes", data);
			assert.deepEqual(await supervisor.writeTaskInput(input.value, "bytes", data), first);
			const conflict = await supervisor.writeTaskInput(input.value, "bytes", { kind: "eof" });
			assert.equal(!conflict.ok && conflict.error.code, "OperationConflict");
			const full = await supervisor.writeTaskInput(input.value, "full", {
				kind: "bytes",
				bytes: Buffer.alloc(65537),
			});
			assert.equal(!full.ok && full.error.code, "InputBackpressure");
			assert.deepEqual(await supervisor.writeTaskInput(input.value, "eof", { kind: "eof" }), {
				ok: true,
				value: { operationId: "eof", acceptedBytes: 0, kind: "eof" },
			});
			const wait = supervisor.waitForTask(started.value, 5000);
			assert.ok(wait.ok);
			const outcome = await supervisor.observeTaskWait(wait.value);
			assert.ok(outcome.ok && outcome.value.kind === "settled");
			const output = await supervisor.readTaskOutput(started.value, { start: "0", maximumBytes: 8192 });
			assert.ok(output.ok);
			assert.deepEqual(Buffer.concat(output.value.chunks.map((chunk) => chunk.bytes)), data.bytes);
		} finally {
			const closed = await supervisor.closeTaskOwner(owner.value, "session-close");
			assert.ok(closed.ok, JSON.stringify(closed));
		}
	},
);

// RFC #2884: the PTY uses the same owner lifetime and preserves terminal sizing.
test.runIf(process.platform !== "win32")("supervised PTY resizes, streams and reaps through the owner", async () => {
	const supervisor = new native.TaskSupervisor();
	const scope = { kind: "session" as const, sessionId: crypto.randomUUID() };
	const owner = supervisor.openTaskOwner(supervisor.bindHostSession(scope), scope);
	assert.ok(owner.ok);
	try {
		const started = await supervisor.startCommandTask(
			owner.value,
			{
				kind: "command",
				command: "while true; do stty size; sleep 0.02; done",
				terminal: { kind: "pty", columns: 80, rows: 24 },
			},
			"pty",
		);
		assert.ok(started.ok, JSON.stringify(started));
		assert.ok(supervisor.resizeTaskTerminal(started.value, 100, 30).ok);
		const deadline = Date.now() + 5000;
		let text = "";
		while (!text.includes("30 100")) {
			assert.ok(Date.now() < deadline, "PTY resize output deadline");
			const page = await supervisor.readTaskOutput(started.value, { start: "0", maximumBytes: 8192 });
			assert.ok(page.ok);
			text = Buffer.concat(page.value.chunks.map((chunk) => chunk.bytes)).toString();
			if (!text.includes("30 100")) await sleep(10);
		}
		const wait = supervisor.waitForTask(started.value, 0);
		assert.ok(wait.ok);
		const observation = await supervisor.observeTaskWait(wait.value);
		assert.ok(observation.ok && observation.value.kind === "yielded");
	} finally {
		const receipt = await supervisor.closeTaskOwner(owner.value, "session-close");
		assert.ok(receipt.ok, JSON.stringify(receipt));
		for (const task of receipt.value.tasks) assert.equal(task.cleanup.kind, "reaped");
	}
});

// RFC #2884: real streams use injected caps; no 5 GiB fixture is allocated.
test.runIf(process.platform !== "win32")(
	"drained command keeps running beyond its cap and exposes original-offset omissions",
	async () => {
		const supervisor = new native.TaskSupervisor();
		const scope = { kind: "session" as const, sessionId: crypto.randomUUID() };
		const owner = supervisor.openTaskOwner(supervisor.bindHostSession(scope), scope);
		assert.ok(owner.ok);
		try {
			const script = 'setInterval(()=>process.stdout.write("0123456789éabcdefghij"),10)';
			const task = await supervisor.startCommandTask(
				owner.value,
				{ kind: "command", command: `exec node -e '${script}'`, terminal: { kind: "pipe" } },
				"drained",
				{ sink: "drained", diskCapBytes: 11, livePreviewBytes: 8, foregroundSpillBytes: 8, background: true },
			);
			assert.ok(task.ok);
			const deadline = Date.now() + 5000;
			let omitted = false;
			while (!omitted) {
				assert.ok(Date.now() < deadline, "drained output barrier");
				const page = await supervisor.readTaskOutput(task.value, { start: "0", maximumBytes: 8192 });
				assert.ok(page.ok);
				omitted = page.value.omittedRanges.length > 0;
				if (omitted) {
					assert.equal(page.value.omittedRanges[0].start, "11");
					assert.equal(page.value.chunks[0].bytes[10], 0xc3);
				} else await sleep(10);
			}
			const wait = supervisor.waitForTask(task.value, 0);
			assert.ok(wait.ok);
			const result = await supervisor.observeTaskWait(wait.value);
			assert.ok(result.ok && result.value.kind === "yielded");
		} finally {
			assert.ok((await supervisor.closeTaskOwner(owner.value, "session-close")).ok);
		}
	},
);

test.runIf(process.platform !== "win32")(
	"file spool enforces its cap during collection and kills overflow after yield",
	async () => {
		const supervisor = new native.TaskSupervisor();
		const scope = { kind: "session" as const, sessionId: crypto.randomUUID() };
		const owner = supervisor.openTaskOwner(supervisor.bindHostSession(scope), scope);
		assert.ok(owner.ok);
		try {
			const task = await supervisor.startCommandTask(
				owner.value,
				{
					kind: "command",
					command: `exec node -e 'setInterval(()=>process.stdout.write("abcdefgh"),25)'`,
					terminal: { kind: "pipe" },
				},
				"spool",
				{ diskCapBytes: 4 },
			);
			assert.ok(task.ok);
			const deadline = Date.now() + 5000;
			while (true) {
				const page = await supervisor.readTaskOutput(task.value, { start: "0", maximumBytes: 8192 });
				assert.ok(page.ok);
				if (page.value.chunks.some((chunk) => BigInt(chunk.offsets.end) > 4n)) break;
				assert.ok(Date.now() < deadline, "foreground overflow barrier");
				await sleep(10);
			}
			const foreground = supervisor.waitForTask(task.value, 0);
			assert.ok(foreground.ok);
			const yielded = await supervisor.observeTaskWait(foreground.value);
			assert.ok(yielded.ok && yielded.value.kind === "yielded", "foreground overflow must remain live until yield");
			const background = supervisor.waitForTask(task.value, 8000);
			assert.ok(background.ok);
			const settled = await supervisor.observeTaskWait(background.value);
			assert.ok(settled.ok && settled.value.kind === "settled");
			assert.equal(settled.value.result.kind, "failed");
			if (settled.value.result.kind === "failed") {
				assert.equal(settled.value.result.code, "OutputLimitExceeded");
				assert.equal(settled.value.result.message, "Background command killed: output limit exceeded (5 GiB)");
			}
		} finally {
			assert.ok((await supervisor.closeTaskOwner(owner.value, "session-close")).ok);
		}
	},
);

const PIPE_BYTES = 1_000_000;
/** F_SETPIPE_SZ: Linux's fcntl that resizes a pipe. */
const F_SETPIPE_SZ = 1031;
/**
 * Whether a process here can enlarge a pipe to hold the whole payload, tried on a pipe of its own: the host's pipe-size
 * limit, the user's pipe quota or a sandbox can refuse it, and then the case below cannot leave its output in the pipe.
 */
const pipeGrows =
	process.platform === "linux" &&
	spawnSync(
		"python3",
		[
			"-c",
			`import fcntl, os, sys; _, w = os.pipe(); sys.exit(0 if fcntl.fcntl(w, ${F_SETPIPE_SZ}, 1 << 20) >= ${PIPE_BYTES} else 3)`,
		],
		{ stdio: "ignore" },
	).status === 0;

// #7111: one pass of a command's loop reads at most 64 KiB of each pipe. The whole payload fits in the enlarged pipe, so
// the command can exit before the loop has read it; how much the loop read before the exit is up to scheduling. When it
// read none, as on an idle machine, a loop that stopped at the pass that saw the exit would keep 64 KiB of it. Whatever
// it read before, the loop must read on until the pipe ends and keep every byte.
test.runIf(pipeGrows)("a command that exits with a megabyte still in its pipe has every byte kept", async () => {
	const supervisor = new native.TaskSupervisor();
	const scope = { kind: "session" as const, sessionId: crypto.randomUUID() };
	const owner = supervisor.openTaskOwner(supervisor.bindHostSession(scope), scope);
	assert.ok(owner.ok);
	try {
		// Exits 3, writing nothing, if its pipe cannot be made to hold the payload after all: the resize is refused or
		// gives less. Otherwise it writes the payload and exits at once, without the interpreter's teardown, so the loop
		// has as little time as can be to read it first.
		const script = [
			"import fcntl, os",
			"try:",
			`    ok = fcntl.fcntl(1, ${F_SETPIPE_SZ}, 1 << 20) >= ${PIPE_BYTES}`,
			"except OSError:",
			"    ok = False",
			"if not ok:",
			"    os._exit(3)",
			`v = memoryview(b"y" * ${PIPE_BYTES})`,
			"while v:",
			"    v = v[os.write(1, v):]",
			"os._exit(0)",
		].join("\n");
		const task = await supervisor.startCommandTask(
			owner.value,
			{ kind: "command", command: `exec python3 -c '${script}'`, terminal: { kind: "pipe" } },
			"exit-with-full-pipe",
		);
		assert.ok(task.ok);
		const wait = supervisor.waitForTask(task.value, 20_000);
		assert.ok(wait.ok);
		const settled = await supervisor.observeTaskWait(wait.value);
		assert.ok(settled.ok && settled.value.kind === "settled");
		const result = settled.value.result;
		assert.ok(
			result.kind === "completed" && result.exitCode === 0,
			`the command wrote its payload: ${JSON.stringify(result)}`,
		);
		let read = 0;
		let start = "0";
		for (let page = 0; page < 64; page++) {
			const output = await supervisor.readTaskOutput(task.value, { start, maximumBytes: 1 << 20 });
			assert.ok(output.ok);
			assert.deepEqual(output.value.omittedRanges, []);
			const bytes = output.value.chunks.reduce((sum, chunk) => sum + chunk.bytes.length, 0);
			if (bytes === 0) break;
			read += bytes;
			start = output.value.chunks.at(-1)!.offsets.end;
		}
		assert.equal(read, PIPE_BYTES);
	} finally {
		assert.ok((await supervisor.closeTaskOwner(owner.value, "session-close")).ok);
	}
});
