import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { getProjectTrustPath, ProjectTrustStore, TRUST_LOCK_WAIT_MS } from "../src/core/trust-manager.ts";
import { captureWarnings, children, waitForWarnings } from "./trust-store-files.js";

const ASYNC_WAIT_HOLD_MS = TRUST_LOCK_WAIT_MS / 25;
const ASYNC_WAIT_PROBE_MS = 5;
const ASYNC_WAIT_MIN_TICKS = 5;

// Permission bits do not deny root, and Windows ignores them.
const posixNonRoot = process.platform === "win32" || process.getuid?.() === 0 ? it.skip : it;

let sandbox: string;
let agentDir: string;
let trustPath: string;
beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "atomic-trust-concurrency-")));
	agentDir = join(sandbox, "agent");
	mkdirSync(agentDir, { recursive: true });
	trustPath = join(agentDir, "trust.json");
});

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await child.exited;
	}
	rmSync(sandbox, { recursive: true, force: true });
});

describe("trust store under concurrent sessions (#4952)", () => {
	posixNonRoot("reads an unreadable trust.json as empty but refuses to save over it (#4952)", async () => {
		const project = join(sandbox, "project");
		writeFileSync(trustPath, JSON.stringify({ [getProjectTrustPath(project)]: true }));
		const before = readFileSync(trustPath, "utf8");
		chmodSync(trustPath, 0o000);
		const store = new ProjectTrustStore(agentDir);
		const capture = captureWarnings();
		try {
			assert.equal(store.get(project), null);
			assert.throws(() => store.set(join(sandbox, "other"), false), { code: "EACCES" });
			await waitForWarnings();
		} finally {
			capture.stop();
			chmodSync(trustPath, 0o600);
		}

		assert.equal(capture.warnings.length, 1);
		assert.equal(readFileSync(trustPath, "utf8"), before);
	});

	posixNonRoot("fails a save at once when the trust lock cannot be created (#4952)", () => {
		chmodSync(agentDir, 0o500);
		try {
			const started = Date.now();
			assert.throws(() => new ProjectTrustStore(agentDir).set(join(sandbox, "project"), true), { code: "EACCES" });
			assert.ok(Date.now() - started < 1_000);
		} finally {
			chmodSync(agentDir, 0o700);
		}
	});

	it("waits for another process's trust lock without blocking the event loop, and saves once it is released", async () => {
		const project = join(sandbox, "project");
		const lockPath = `${trustPath}.lock`;
		mkdirSync(lockPath);
		let ticks = 0;
		const probe = setInterval(() => {
			ticks += 1;
		}, ASYNC_WAIT_PROBE_MS);
		const release = setTimeout(() => rmSync(lockPath, { recursive: true, force: true }), ASYNC_WAIT_HOLD_MS);
		try {
			await new ProjectTrustStore(agentDir).setManyAsync([{ path: project, decision: true }]);
		} finally {
			clearInterval(probe);
			clearTimeout(release);
		}

		assert.equal(await new ProjectTrustStore(agentDir).getAsync(project), true);
		assert.ok(ticks >= ASYNC_WAIT_MIN_TICKS, `the event loop ran only ${ticks} times while the save waited`);
	});
});
