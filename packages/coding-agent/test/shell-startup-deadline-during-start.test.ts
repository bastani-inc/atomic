import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	loadShellStartup,
	SHELL_STARTUP_TIMEOUT_MS,
	ShellStartupError,
	type ShellStartupTarget,
} from "../src/core/shell-startup/shell-startup-files.ts";
import type * as HostSpawnModule from "../src/utils/host-spawn.ts";
import { getShellConfigAsync } from "../src/utils/shell.ts";

const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

type ContainedInterceptor = (
	actual: typeof HostSpawnModule.spawnContainedProcess,
	file: string,
	args: readonly string[],
	options?: HostSpawnModule.HostSpawnOptions,
) => Promise<HostSpawnModule.ContainedChildProcess | undefined>;

let interceptContained: ContainedInterceptor | undefined;

vi.mock("../src/utils/host-spawn.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof HostSpawnModule>();
	return {
		...actual,
		spawnContainedProcess: (file: string, args: readonly string[], options?: HostSpawnModule.HostSpawnOptions) =>
			interceptContained === undefined
				? actual.spawnContainedProcess(file, args, options)
				: interceptContained(actual.spawnContainedProcess, file, args, options),
	};
});

async function bashTarget(): Promise<ShellStartupTarget | undefined> {
	const config = await getShellConfigAsync();
	if (config.commandTransport === "stdin") return undefined;
	const lower = config.shell.toLowerCase();
	if (!lower.endsWith("bash") && !lower.endsWith("bash.exe")) return undefined;
	return { family: "bash", source: config.shell, runner: "bash", runnerPath: config.shell };
}

describe("shell startup deadline while a native start is pending", () => {
	let sandbox: string;
	let home: string;
	let sessionTemp: string;

	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-startup-start-deadline-")));
		home = join(sandbox, "home");
		sessionTemp = join(sandbox, "session-tmp");
		mkdirSync(home);
		interceptContained = undefined;
	});

	afterEach(() => {
		interceptContained = undefined;
		vi.useRealTimers();
		rmSync(sandbox, { recursive: true, force: true });
	});

	function writeMarkerProfile(): string {
		const marker = join(home, "profile-ran");
		const script = 'printf ran > "$HOME/profile-ran"\nalias hi="echo hi"\n';
		writeFileSync(join(home, ".bashrc"), script);
		writeFileSync(join(home, ".profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\n");
		return marker;
	}

	function environment(): NodeJS.ProcessEnv {
		return {
			...process.env,
			HOME: home,
			TERM: "dumb",
			LANG: "C.UTF-8",
		};
	}

	test("a start held past the startup deadline cancels before running the profile and reports a timeout", async () => {
		const target = await bashTarget();
		if (target === undefined) return;
		const marker = writeMarkerProfile();
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		interceptContained = async (actual, file, args, options) => {
			entered.resolve(options?.signal);
			await release.promise;
			return actual(file, args, options);
		};

		vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
		const loading = loadShellStartup(target, {
			dir: sessionTemp,
			cwd: sandbox,
			env: environment(),
		}).then(
			() => ({ ok: true as const }),
			(error: unknown) => ({ ok: false as const, error }),
		);

		const startSignal = await entered.promise;
		await vi.advanceTimersByTimeAsync(SHELL_STARTUP_TIMEOUT_MS + 100);
		release.resolve();
		await realSleep(300);
		await vi.advanceTimersByTimeAsync(100);

		const outcome = await loading;
		assert.equal(existsSync(marker), false, "the startup profile ran after the deadline had passed");
		assert.equal(startSignal?.aborted, true, "the deadline timer did not abort the pending start");
		assert.equal(outcome.ok, false, "the timed-out startup load unexpectedly succeeded");
		if (!outcome.ok) {
			assert.ok(outcome.error instanceof ShellStartupError);
			assert.match(outcome.error.message, /took longer than 10 seconds to start/);
		}
		assert.deepEqual(existsSync(sessionTemp) ? readdirSync(sessionTemp) : [], []);
	});

	test("a session close while the start is pending reports the session closed rather than a timeout", async () => {
		const target = await bashTarget();
		if (target === undefined) return;
		const marker = writeMarkerProfile();
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const release = Promise.withResolvers<void>();
		interceptContained = async (actual, file, args, options) => {
			entered.resolve(options?.signal);
			await release.promise;
			return actual(file, args, options);
		};

		vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
		const session = new AbortController();
		const loading = loadShellStartup(target, {
			dir: sessionTemp,
			cwd: sandbox,
			env: environment(),
			signal: session.signal,
		}).then(
			() => ({ ok: true as const }),
			(error: unknown) => ({ ok: false as const, error }),
		);

		const startSignal = await entered.promise;
		session.abort();
		assert.equal(startSignal?.aborted, true, "closing the session did not abort the pending start");
		release.resolve();
		await realSleep(200);
		await vi.advanceTimersByTimeAsync(100);

		const outcome = await loading;
		assert.equal(outcome.ok, false);
		if (!outcome.ok) {
			assert.ok(outcome.error instanceof ShellStartupError);
			assert.equal(outcome.error.message, "the session closed");
		}
		assert.equal(existsSync(marker), false, "the startup profile ran after the session closed");
	});

	test("a failed start resolving right after the deadline still keeps its deferred error observed", async () => {
		const target = await bashTarget();
		if (target === undefined) return;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let endedTree = false;
		let releasedTree = false;
		interceptContained = async () => {
			entered.resolve();
			await release.promise;
			const child = nodeSpawn(join(sandbox, "atomic-no-such-shell"), [], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			return Object.assign(child, {
				endTree: () => {
					endedTree = true;
					return true;
				},
				releaseTree: () => {
					releasedTree = true;
				},
			}) as unknown as HostSpawnModule.ContainedChildProcess;
		};

		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		try {
			vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
			const loading = loadShellStartup(target, {
				dir: sessionTemp,
				cwd: sandbox,
				env: environment(),
			}).then(
				() => ({ ok: true as const }),
				(error: unknown) => ({ ok: false as const, error }),
			);

			await entered.promise;
			await vi.advanceTimersByTimeAsync(SHELL_STARTUP_TIMEOUT_MS + 100);
			release.resolve();
			const outcome = await loading;
			await realSleep(200);

			assert.equal(outcome.ok, false);
			if (!outcome.ok) {
				assert.ok(outcome.error instanceof ShellStartupError);
				assert.match(outcome.error.message, /took longer than 10 seconds to start/);
			}
			assert.equal(endedTree, true, "endTree was not called on the late-resolving child");
			assert.equal(releasedTree, true, "releaseTree was not called on the late-resolving child");
			expect(uncaught).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
		}
	});

	test("a replay check held past the remaining startup budget cancels before running and reports a timeout", async () => {
		const target = await bashTarget();
		if (target === undefined) return;
		writeFileSync(join(home, ".bashrc"), 'alias hi="echo hi"\n');
		writeFileSync(join(home, ".profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\n");

		let calls = 0;
		const replayEntered = Promise.withResolvers<AbortSignal | undefined>();
		const releaseReplay = Promise.withResolvers<void>();
		interceptContained = async (actual, file, args, options) => {
			calls++;
			if (calls === 2) {
				replayEntered.resolve(options?.signal);
				await releaseReplay.promise;
			}
			return actual(file, args, options);
		};

		vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
		const loading = loadShellStartup(target, {
			dir: sessionTemp,
			cwd: sandbox,
			env: environment(),
		}).then(
			() => ({ ok: true as const }),
			(error: unknown) => ({ ok: false as const, error }),
		);

		const replaySignal = await replayEntered.promise;
		await vi.advanceTimersByTimeAsync(SHELL_STARTUP_TIMEOUT_MS + 100);
		releaseReplay.resolve();
		await realSleep(200);
		await vi.advanceTimersByTimeAsync(100);

		const outcome = await loading;
		assert.equal(outcome.ok, false, "the timed-out replay check unexpectedly succeeded");
		assert.equal(replaySignal?.aborted, true, "the deadline timer did not abort the pending replay check");
		if (!outcome.ok) {
			assert.ok(outcome.error instanceof ShellStartupError);
			assert.match(outcome.error.message, /took longer than 10 seconds to start/);
		}
		assert.deepEqual(existsSync(sessionTemp) ? readdirSync(sessionTemp) : [], []);
	});
});
