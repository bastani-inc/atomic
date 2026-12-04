import assert from "node:assert/strict";
import { test } from "vitest";
import { startPtyProgram } from "../helpers/pty-program.js";
import { bunExecutable } from "../helpers/runtime.js";

const STEP_TIMEOUT_MS = 15_000;
const RUNS = 20;

test("a program's last line counts even when the program exits right after printing it", async () => {
	for (let run = 0; run < RUNS; run++) {
		const pty = startPtyProgram({
			executable: bunExecutable(),
			args: ["-e", `process.stdout.write("FINAL LINE ${run}\\n"); process.exit(0);`],
			cwd: process.cwd(),
			env: { PATH: process.env.PATH ?? "" },
			timeoutMs: STEP_TIMEOUT_MS,
			cols: 80,
			rows: 10,
		});
		await pty.exited;
		await pty.waitForScreen((screen) => screen.includes(`FINAL LINE ${run}`), STEP_TIMEOUT_MS, "final line");
		assert.match(pty.output(), new RegExp(`FINAL LINE ${run}`));
	}
});
