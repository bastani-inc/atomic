import type * as ChildProcessModule from "node:child_process";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createLocalBashOperations } from "../src/core/tools/bash.ts";
import { HOST_SPAWN_ENV } from "../src/utils/host-spawn.ts";

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcessModule>();
	return { ...actual, spawn: vi.fn(actual.spawn) };
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.mocked(spawn).mockReset();
});

test("a bash command cancelled while its shell fails to start reports the cancel, and the failed start raises nothing", async () => {
	vi.stubEnv(HOST_SPAWN_ENV, "child-process");
	const actual = await vi.importActual<typeof ChildProcessModule>("node:child_process");
	const controller = new AbortController();
	// The cancel lands as the shell is started, and the start then fails the way a missing shell does: with an `error`
	// event after the start returned.
	vi.mocked(spawn).mockImplementationOnce(((_file: string, args: readonly string[], options: object) => {
		controller.abort();
		return actual.spawn(join(tmpdir(), "atomic-no-such-shell"), [...args], options);
	}) as typeof spawn);
	const uncaught: unknown[] = [];
	const onUncaught = (error: unknown) => uncaught.push(error);
	process.on("uncaughtException", onUncaught);
	try {
		const execution = createLocalBashOperations().exec("echo started", tmpdir(), {
			onData: () => {},
			signal: controller.signal,
			env: { ...process.env },
		});
		await expect(execution).rejects.toThrow("aborted");
		await new Promise((resolve) => setTimeout(resolve, 200));
	} finally {
		process.off("uncaughtException", onUncaught);
	}
	expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
	expect(uncaught).toEqual([]);
});
