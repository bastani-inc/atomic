import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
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
import { isProcessAlive as isInstanceProcessAlive } from "../../packages/intercom/broker/broker-instance.js";
import { endUnansweredBroker } from "../../packages/intercom/broker/broker-process.js";
import { isBrokerStatusReport } from "../../packages/intercom/broker/broker-status.js";
import { isProcessAlive as isStopProcessAlive } from "../../packages/intercom/broker/broker-stop.js";
import { queryIntercomBroker, restartIntercomBroker } from "../../packages/intercom/broker/control.js";
import { getBrokerPidPath, getBrokerSocketPath } from "../../packages/intercom/broker/paths.js";
import * as intercomGuard from "../../packages/intercom/broker/process-group-signal.js";
import { pidOf } from "../../packages/intercom/broker/stale-lock-file.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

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

	test("Intercom endUnansweredBroker on macOS refuses invalid or self PIDs even with missing start time, and still signals valid brokers", async () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });

		for (const bad of [...INVALID_EXTERNAL_PIDS, process.pid]) {
			await endUnansweredBroker({
				pid: bad as number,
				started: undefined,
				wroteBrokerPid: "unknown",
			});
		}
		assert.deepEqual(vi.mocked(process.kill).mock.calls, []);

		const validPid = validExternalPid(54_321);
		await endUnansweredBroker({
			pid: validPid,
			started: undefined,
			wroteBrokerPid: "unknown",
		});
		assert.deepEqual(vi.mocked(process.kill).mock.calls, [[validPid, "SIGTERM"]]);
	});

	test("Intercom status admission, lock pidOf, and broker liveness probes reject invalid PIDs without calling process.kill", () => {
		const invalidPositivePids: readonly unknown[] = [
			undefined,
			null,
			0,
			-0,
			-1,
			-42,
			0.5,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			0x8000_0000,
			2 ** 32,
			2 ** 32 + 1,
			"1234",
		];
		for (const bad of invalidPositivePids) {
			assert.equal(
				isBrokerStatusReport({ pid: bad as number, sessions: 0, multiNode: { status: "off" } }),
				false,
				`expected status report rejection for pid=${String(bad)}`,
			);
			assert.equal(isStopProcessAlive(bad as number), false, `expected stop liveness false for pid=${String(bad)}`);
			assert.equal(
				isInstanceProcessAlive(bad as number),
				false,
				`expected instance liveness false for pid=${String(bad)}`,
			);
		}
		assert.deepEqual(vi.mocked(process.kill).mock.calls, []);

		for (const valid of [1, validExternalPid(), intercomGuard.MAX_POSIX_PID]) {
			assert.equal(isBrokerStatusReport({ pid: valid, sessions: 0, multiNode: { status: "off" } }), true);
			assert.equal(isStopProcessAlive(valid), true);
			assert.equal(isInstanceProcessAlive(valid), true);
		}
		assert.equal(pidOf("-1\n"), undefined);
		assert.equal(pidOf("0\n"), undefined);
		assert.equal(pidOf("4294967297\n"), undefined);
		assert.equal(pidOf("123abc\n"), undefined);
		assert.equal(pidOf("4242 123456\n"), 4242);
	});

	test.skipIf(process.platform === "win32")(
		"legacy Intercom broker control rejects invalid broker.pid values without probing or signalling process.kill",
		async () => {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
			const agentDir = makeTempDirectory("pgkill-legacy-");
			const socketPath = getBrokerSocketPath(process.platform, agentDir);
			const pidPath = getBrokerPidPath(agentDir);
			mkdirSync(dirname(socketPath), { recursive: true });
			const server = createServer((socket) => {
				socket.once("data", () => socket.destroy());
			});
			try {
				await new Promise<void>((resolve, reject) => {
					const onError = (error: Error): void => {
						server.off("listening", onListening);
						reject(error);
					};
					const onListening = (): void => {
						server.off("error", onError);
						resolve();
					};
					server.once("error", onError);
					server.once("listening", onListening);
					server.listen(socketPath);
				});
				for (const badContent of ["-1\n", "0\n", "1.5\n", "4294967297\n", "2147483648\n", "123abc\n"]) {
					writeFileSync(pidPath, badContent, "utf8");
					const query = await queryIntercomBroker(agentDir, 500);
					assert.deepEqual(
						query,
						{ state: "legacy" },
						`expected legacy without pid for ${JSON.stringify(badContent)}`,
					);
					await assert.rejects(
						() => restartIntercomBroker(agentDir, { stopTimeoutMs: 200, reconnectTimeoutMs: 200 }),
						/does not name its process/u,
					);
				}
				assert.deepEqual(vi.mocked(process.kill).mock.calls, []);
			} finally {
				if (server.listening) {
					await new Promise<void>((resolve) => server.close(() => resolve()));
				}
				removeTempDirectory(agentDir);
			}
		},
	);
});
