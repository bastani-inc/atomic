import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { startPtyProgram } from "../helpers/pty-program.js";
import { bunExecutable, makeTempDirectory, moduleDir, removeTempDirectory } from "../helpers/runtime.js";

const RAW_MODE_SWITCH_DELAY_MS = 500;
const PTY_STEP_TIMEOUT_MS = 15_000;
const SYNTHETIC_SECRET = "sk-synthetic-echo-probe-6960";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

test("the API-key prompt never echoes input written the moment the prompt appears (#6960)", async () => {
	const root = makeTempDirectory("auth-secret-echo-");
	cleanups.push(() => removeTempDirectory(root));
	const pty = startPtyProgram({
		executable: bunExecutable(),
		args: [join(moduleDir(import.meta.url), "fixtures/auth-secret-prompt.ts")],
		cwd: root,
		env: { PATH: process.env.PATH ?? "", RAW_MODE_SWITCH_DELAY_MS: String(RAW_MODE_SWITCH_DELAY_MS) },
		timeoutMs: PTY_STEP_TIMEOUT_MS * 3,
		cols: 120,
		rows: 24,
	});
	cleanups.push(async () => {
		pty.kill();
		await pty.exited;
	});

	await pty.waitForScreen((screen) => screen.includes("API key:"), PTY_STEP_TIMEOUT_MS, "API-key prompt");
	pty.write(`${SYNTHETIC_SECRET}\r`);
	await pty.waitForScreen((screen) => screen.includes("READ "), PTY_STEP_TIMEOUT_MS, "secret read");

	assert.match(pty.output(), new RegExp(`READ ${SYNTHETIC_SECRET.length}\\b`));
	assert.equal(pty.output().includes(SYNTHETIC_SECRET), false, "the terminal echoed the secret");
});
