import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, test, vi } from "vitest";

const probes = vi.hoisted(() => ({
	calledHere: 0,
	worker: "fails to start" as "fails to start" | "ends once running",
}));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("child_process")>()),
	execFile: () => {
		probes.calledHere++;
		throw Object.assign(new Error("Access to this API has been restricted"), { code: "ERR_ACCESS_DENIED" });
	},
}));

/** A worker that reports an error and ends without an answer, before it runs or once it does. */
vi.mock("worker_threads", async (importOriginal) => ({
	...(await importOriginal<typeof import("worker_threads")>()),
	Worker: class extends EventEmitter {
		constructor() {
			super();
			setImmediate(() => {
				if (probes.worker === "ends once running") this.emit("online");
				this.emit("error", new Error("the worker stopped"));
				this.emit("exit", 1);
			});
		}
		unref() {}
		terminate() {
			return Promise.resolve(0);
		}
	},
}));

import { probeVersionsOffThisThread, runVersionProbe } from "../src/utils/version-probe.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	probeVersionsOffThisThread();
	probes.calledHere = 0;
});
afterEach(() => {
	Object.defineProperty(process, "platform", platform);
});

test("a probe whose worker cannot start runs once on this thread, and a refusal to start the process there fails its caller", async () => {
	probes.worker = "fails to start";

	await assert.rejects(runVersionProbe("git", { env: {} }), { code: "ERR_ACCESS_DENIED" });
	assert.equal(probes.calledHere, 1);
});

test("a probe whose worker ends without an answer once it ran fails its caller without starting the process again", async () => {
	probes.worker = "ends once running";

	await assert.rejects(runVersionProbe("git", { env: {} }), /ended without its result/);
	assert.equal(probes.calledHere, 0);
});
