import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as native from "@bastani/atomic-natives";
import { test } from "vitest";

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
