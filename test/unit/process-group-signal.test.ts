import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { endProcessGroupAtExit } from "../../packages/coding-agent/src/modes/interactive-engine/engine-quit-intent.js";
import * as codingAgentGuard from "../../packages/coding-agent/src/utils/process-group-signal.js";
import {
	killChildProcessTree,
	killProcessTree,
	killTrackedDetachedChildren,
	trackDetachedChildPid,
} from "../../packages/coding-agent/src/utils/shell.js";
import * as intercomGuard from "../../packages/intercom/broker/process-group-signal.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const pidDescriptor = Object.getOwnPropertyDescriptor(process, "pid");

function validExternalPid(preferred = 12_345): number {
	return process.pid === preferred ? preferred + 1 : preferred;
}

function errno(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(code), { code });
}

const INVALID_EXTERNAL_PIDS: readonly unknown[] = [
	undefined,
	null,
	0,
	-0,
	1,
	-1,
	-42,
	0.5,
	1.1,
	1.5,
	2.5,
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	0x8000_0000,
	2 ** 32,
	2 ** 32 + 1,
	Number.MAX_SAFE_INTEGER,
	Number.MIN_SAFE_INTEGER,
	"1234",
	{},
];

describe("POSIX process-group signal guard helpers", () => {
	beforeEach(() => {
		vi.spyOn(process, "kill").mockReturnValue(true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		if (pidDescriptor) Object.defineProperty(process, "pid", pidDescriptor);
	});

	for (const [name, mod] of [
		["coding-agent", codingAgentGuard],
		["intercom", intercomGuard],
	] as const) {
		describe(`${name} guard`, () => {
			test("refuses 0, 1, negatives, floats, NaN, int32 wraparound, non-numbers, and process.pid without calling process.kill", () => {
				for (const bad of [...INVALID_EXTERNAL_PIDS, process.pid]) {
					assert.equal(mod.isSafeExternalProcessGroupId(bad), false, `expected invalid: ${String(bad)}`);
					assert.equal(
						mod.signalProcessGroup(bad as number | undefined, "SIGTERM"),
						"refused",
						`expected refused SIGTERM for ${String(bad)}`,
					);
					assert.equal(
						mod.signalProcessGroup(bad as number | undefined, "SIGKILL"),
						"refused",
						`expected refused SIGKILL for ${String(bad)}`,
					);
					assert.equal(
						mod.isProcessGroupAlive(bad as number | undefined),
						false,
						`expected not-alive for ${String(bad)}`,
					);
				}
				assert.deepEqual(vi.mocked(process.kill).mock.calls, []);
			});

			test("signals valid external PIDs at lower, typical, and MAX_POSIX_PID bounds", () => {
				const bounds = [process.pid === 2 ? 3 : 2, validExternalPid(), mod.MAX_POSIX_PID].filter(
					(pid) => pid !== process.pid,
				);
				for (const pid of bounds) {
					assert.equal(mod.isSafeExternalProcessGroupId(pid), true);
					assert.equal(mod.signalProcessGroup(pid, "SIGTERM"), "signalled");
				}
				assert.deepEqual(
					vi.mocked(process.kill).mock.calls,
					bounds.map((pid) => [-pid, "SIGTERM"]),
				);
			});

			test("maps ESRCH to not-found and rethrows EPERM", () => {
				const pid = validExternalPid();
				vi.mocked(process.kill).mockImplementationOnce(() => {
					throw errno("ESRCH");
				});
				assert.equal(mod.signalProcessGroup(pid, "SIGKILL"), "not-found");

				vi.mocked(process.kill).mockImplementationOnce(() => {
					throw errno("EPERM");
				});
				assert.throws(() => mod.signalProcessGroup(pid, "SIGKILL"), { code: "EPERM" });
			});

			test("isProcessGroupAlive treats signalled and EPERM as alive, ESRCH as dead", () => {
				const pid = validExternalPid();
				assert.equal(mod.isProcessGroupAlive(pid), true);

				vi.mocked(process.kill).mockImplementationOnce(() => {
					throw errno("EPERM");
				});
				assert.equal(mod.isProcessGroupAlive(pid), true);

				vi.mocked(process.kill).mockImplementationOnce(() => {
					throw errno("ESRCH");
				});
				assert.equal(mod.isProcessGroupAlive(pid), false);
			});
		});
	}

	test("signalOwnLedProcessGroup signals -process.pid only when process.pid is in [2, MAX_POSIX_PID]", () => {
		const ownPid = validExternalPid(42_420);
		Object.defineProperty(process, "pid", { configurable: true, value: ownPid });
		assert.equal(codingAgentGuard.signalOwnLedProcessGroup(0), "signalled");
		assert.equal(codingAgentGuard.signalOwnLedProcessGroup("SIGKILL"), "signalled");
		assert.deepEqual(vi.mocked(process.kill).mock.calls, [
			[-ownPid, 0],
			[-ownPid, "SIGKILL"],
		]);

		vi.mocked(process.kill).mockClear();
		for (const badSelfPid of [0, 1, -1, 1.5, Number.NaN, 0x8000_0000, 2 ** 32 + 1]) {
			Object.defineProperty(process, "pid", { configurable: true, value: badSelfPid });
			assert.equal(
				codingAgentGuard.signalOwnLedProcessGroup("SIGKILL"),
				"refused",
				`expected refused own-group kill for pid=${String(badSelfPid)}`,
			);
		}
		assert.deepEqual(vi.mocked(process.kill).mock.calls, []);
	});

	test("suspendCurrentProcessGroup sends only SIGTSTP to pid 0", () => {
		codingAgentGuard.suspendCurrentProcessGroup();
		assert.deepEqual(vi.mocked(process.kill).mock.calls, [[0, "SIGTSTP"]]);
	});
});

describe("guarded process-group call sites (mocked process.kill)", () => {
	beforeEach(() => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		vi.spyOn(process, "kill").mockReturnValue(true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		if (pidDescriptor) Object.defineProperty(process, "pid", pidDescriptor);
	});

	test("shell killProcessTree, killChildProcessTree, and detached tracking refuse invalid PIDs without calling process.kill", () => {
		const badPids = [0, 1, -1, 1.5, Number.NaN, 2 ** 32, 2 ** 32 + 1, process.pid];
		for (const pid of badPids) {
			killProcessTree(pid);
			trackDetachedChildPid(pid);
			if (pid !== process.pid) {
				const child = {
					pid,
					exitCode: null,
					signalCode: null,
					kill: vi.fn(() => true),
				};
				killChildProcessTree(child, false);
				killChildProcessTree(child, true);
				assert.equal(child.kill.mock.calls.length, 0, `expected no child.kill for invalid pid=${String(pid)}`);
			}
		}
		killTrackedDetachedChildren();
		assert.deepEqual(vi.mocked(process.kill).mock.calls, []);
	});

	test("engine-quit endProcessGroupAtExit refuses container PID 1 without calling process.kill(-1, ...)", () => {
		Object.defineProperty(process, "pid", { configurable: true, value: 1 });
		const onceSpy = vi.spyOn(process, "once");
		endProcessGroupAtExit();
		assert.deepEqual(vi.mocked(process.kill).mock.calls, []);
		assert.equal(onceSpy.mock.calls.length, 0);
	});

	test("PARENT_GUARDIAN_SOURCE killTracked, killSelf, and isParentAlive refuse unsafe PIDs", () => {
		const shellSource = readFileSync(join(root, "packages/coding-agent/src/utils/shell.ts"), "utf8");
		const start = shellSource.indexOf("function exitHost()");
		const end = shellSource.indexOf("const timer = setInterval");
		assert.ok(start > 0 && end > start, "could not locate guardian functions in shell.ts");
		const snippet = shellSource.slice(start, end);

		const killCalls: Array<[number, string | number]> = [];
		let exitCalls = 0;
		const fakeProcess = {
			pid: 4242,
			platform: "linux",
			env: {},
			kill(pid: number, signal: string | number) {
				killCalls.push([pid, signal]);
				return true;
			},
			exit() {
				exitCalls++;
			},
		};
		const workerData = { parentPid: 0, parentCreated: undefined, childEnvironment: {} };
		const buildHelpers = new Function(
			"process",
			"workerData",
			"spawn",
			"join",
			"safeKillCwd",
			`${snippet}\nreturn { killTracked, killSelf, isParentAlive };`,
		) as (
			p: typeof fakeProcess,
			wd: typeof workerData,
			spawn: () => never,
			join: (...a: string[]) => string,
			safeKillCwd: () => undefined,
		) => {
			killTracked: (pid: unknown, entry: { exited: boolean }, native: null) => void;
			killSelf: (native: null) => void;
			isParentAlive: (native: null) => boolean;
		};
		const helpers = buildHelpers(
			fakeProcess,
			workerData,
			() => {
				throw new Error("unexpected spawn");
			},
			(...parts) => parts.join("/"),
			() => undefined,
		);

		for (const bad of [...INVALID_EXTERNAL_PIDS, fakeProcess.pid]) {
			helpers.killTracked(bad, { exited: false }, null);
			helpers.killTracked(bad, { exited: true }, null);
		}
		assert.deepEqual(killCalls, []);

		helpers.killTracked(9999, { exited: false }, null);
		assert.deepEqual(killCalls, [[-9999, "SIGKILL"]]);

		// Container PID 1 must never call process.kill(-1, "SIGKILL").
		killCalls.length = 0;
		fakeProcess.pid = 1;
		helpers.killSelf(null);
		assert.deepEqual(killCalls, [[1, "SIGKILL"]]);
		assert.equal(exitCalls, 1);

		// Normal PID > 1 calls process.kill(-process.pid, "SIGKILL").
		killCalls.length = 0;
		fakeProcess.pid = 4242;
		helpers.killSelf(null);
		assert.deepEqual(killCalls, [[-4242, "SIGKILL"]]);

		// isParentAlive refuses <= 0, non-integers, and > 0x7fffffff.
		killCalls.length = 0;
		for (const badParent of [0, -1, 1.5, Number.NaN, 0x8000_0000, 2 ** 32 + 1]) {
			workerData.parentPid = badParent;
			assert.equal(helpers.isParentAlive(null), false);
		}
		assert.deepEqual(killCalls, []);
	});
});
