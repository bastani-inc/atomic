import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	getProjectTrustPath,
	ProjectTrustStore,
	TRUST_LOCK_WAIT_MS,
	TRUST_READ_SAVE_WAIT_MS,
} from "../src/core/trust-manager.ts";
import { captureWarnings, children, waitForWarnings } from "./trust-store-files.js";

const ASYNC_WAIT_HOLD_MS = TRUST_LOCK_WAIT_MS / 25;
const ASYNC_WAIT_PROBE_MS = 5;
const ASYNC_WAIT_MIN_TICKS = 5;

/** How long the stand-in save below keeps trust.json missing while it holds the lock. */
const SAVE_GAP_MS = 150;

/**
 * Stands in for a save on Windows whose rename over trust.json, refused while a reader had it open, left the name
 * missing for a while: the lock is held and trust.json is away until the "rename" succeeds.
 */
function startSaveGap(trustPath: string): { finishInWorker: (afterMs: number) => Promise<void>; finish: () => void } {
	const lockPath = `${trustPath}.lock`;
	const away = `${trustPath}.away`;
	mkdirSync(lockPath);
	renameSync(trustPath, away);
	const finish = () => {
		renameSync(away, trustPath);
		rmSync(lockPath, { recursive: true, force: true });
	};
	// A synchronous read blocks this thread, so a worker thread ends the gap.
	const finishInWorker = (afterMs: number) =>
		new Promise<void>((resolve, reject) => {
			const worker = new Worker(
				`const { renameSync, rmSync } = require("node:fs");
				const { away, trustPath, lockPath, afterMs } = require("node:worker_threads").workerData;
				setTimeout(() => { renameSync(away, trustPath); rmSync(lockPath, { recursive: true, force: true }); }, afterMs);`,
				{ eval: true, workerData: { away, trustPath, lockPath, afterMs } },
			);
			worker.once("error", reject);
			worker.once("exit", () => resolve());
		});
	return { finishInWorker, finish };
}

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

	it("a read that finds trust.json missing while another process saves waits for that save (#4952)", async () => {
		const project = join(sandbox, "project");
		const store = new ProjectTrustStore(agentDir);
		store.set(project, true);
		const gap = startSaveGap(trustPath);
		const finished = gap.finishInWorker(SAVE_GAP_MS);
		try {
			assert.equal(store.get(project), true);
		} finally {
			await finished;
		}
	});

	it("an asynchronous read that finds trust.json missing while another process saves waits for that save (#4952)", async () => {
		const project = join(sandbox, "project");
		const store = new ProjectTrustStore(agentDir);
		store.set(project, true);
		const gap = startSaveGap(trustPath);
		const finish = setTimeout(gap.finish, SAVE_GAP_MS);
		try {
			assert.equal(await store.getAsync(project), true);
		} finally {
			clearTimeout(finish);
		}
	});

	it("reads a missing trust.json as undecided at once when no save is in progress, its lock is stale, or a file has the lock's name (#4952)", async () => {
		const project = join(sandbox, "project");
		const store = new ProjectTrustStore(agentDir);
		const started = Date.now();
		assert.equal(store.get(project), null);
		assert.equal(await store.getAsync(project), null);
		const lockPath = `${trustPath}.lock`;
		mkdirSync(lockPath);
		const longAgo = new Date(Date.now() - 60_000);
		utimesSync(lockPath, longAgo, longAgo);
		assert.equal(store.get(project), null);
		assert.equal(await store.getAsync(project), null);
		// A file, not the folder a save holds, at the lock's name is no save in progress.
		rmSync(lockPath, { recursive: true });
		writeFileSync(lockPath, "");
		assert.equal(store.get(project), null);
		assert.equal(await store.getAsync(project), null);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < TRUST_READ_SAVE_WAIT_MS / 2, `reads of a missing store took ${elapsed} ms`);
	});

	it("a read gives up on a save that keeps trust.json missing and reads it as undecided (#4952)", async () => {
		const project = join(sandbox, "project");
		const store = new ProjectTrustStore(agentDir);
		store.set(project, true);
		const gap = startSaveGap(trustPath);
		try {
			const started = Date.now();
			assert.equal(store.get(project), null);
			assert.ok(
				Date.now() - started >= TRUST_READ_SAVE_WAIT_MS,
				"the read gave up before the wait for the save ended",
			);
		} finally {
			gap.finish();
		}
	});
});
