import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "vitest";
import { exitedProcess } from "../../../test/helpers/exited-process.js";
import { spawnProcess } from "../../../test/helpers/runtime.js";
import { HOLDER_TEMP_STALE_MS } from "../src/core/lock-holder.ts";
import {
	guardLockRemoval,
	guardLockRemovalSync,
	processMayRunAsync,
	removeStaleLock,
	setNativeLocksForTesting,
	TAKEOVER_MUTEX_STALE_MS,
	takeoverLockPath,
	takeoverMutexPath,
	takeTakeoverMutex,
} from "../src/core/lock-takeover.js";
import { processStartToken } from "../src/core/process-start-token.js";
import { FileSettingsStorage } from "../src/core/settings-storage.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { exitedPid, STALE_MS, staleLock } from "./lock-takeover-fixtures.js";

const LOCK_TAKEOVER_MODULE = fileURLToPath(new URL("../src/core/lock-takeover.ts", import.meta.url));

let directory: string;
let lockPath: string;

beforeEach(() => {
	directory = realpathSync(mkdtempSync(join(tmpdir(), "atomic-lock-takeover-")));
	lockPath = join(directory, "settings.json.lock");
});

afterEach(() => {
	setNativeLocksForTesting(undefined);
	rmSync(directory, { recursive: true, force: true });
});

it.skipIf(process.platform !== "linux")(
	"an exited process awaiting reap cannot still mutate a checkout (#6805)",
	async () => {
		const parent = spawnProcess(
			[
				"python3",
				"-c",
				`import os, sys
pid = os.fork()
if pid == 0: os._exit(0)
os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
print(pid, flush=True)
sys.stdin.read()
os.waitpid(pid, 0)
`,
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
		);
		try {
			const output = await parent.stdout!.getReader().read();
			const pid = Number(new TextDecoder().decode(output.value).trim());
			assert.ok(Number.isSafeInteger(pid) && pid > 0);
			assert.equal(process.kill(pid, 0), true, "the zombie PID is still present");
			assert.equal(await processMayRunAsync({ host: hostname(), pid, started: processStartToken(pid) }), false);
		} finally {
			parent.stdin!.end();
			assert.equal(await parent.exited, 0);
		}
	},
);

describe("removing a stale lock (#5161)", () => {
	it("removes the holder-record temporary files killed writers left when it removes a stale lock (#5161)", () => {
		staleLock(lockPath);
		const old = `${lockPath}.holder.123.old.tmp`;
		const recent = `${lockPath}.holder.456.recent.tmp`;
		const unrelated = join(directory, "settings.json.789.other.tmp");
		const notTemporary = `${lockPath}.holder.backup`;
		for (const path of [old, recent, unrelated, notTemporary]) writeFileSync(path, "{");
		const past = new Date(Date.now() - HOLDER_TEMP_STALE_MS - 1_000);
		for (const path of [old, unrelated, notTemporary]) utimesSync(path, past, past);
		removeStaleLock(lockPath, STALE_MS);
		assert.equal(existsSync(lockPath), false);
		assert.equal(existsSync(old), false);
		assert.equal(existsSync(recent), true, "a recent one may still be written");
		assert.equal(existsSync(unrelated), true, "another file's temporary file is not a holder record's");
		assert.equal(existsSync(notTemporary), true, "only temporary files are removed");
	});

	it("does nothing when the lock's directory is gone, and the mutex cannot be made (#5161)", () => {
		const missing = join(directory, "gone", "settings.json.lock");
		assert.doesNotThrow(() => removeStaleLock(missing, STALE_MS));
		assert.equal(existsSync(join(directory, "gone")), false);
	});
});

describe("proper-lockfile's removal of a stale lock (#5161)", () => {
	it("reports an asynchronous removal that fails (#5161)", async () => {
		mkdirSync(lockPath);
		writeFileSync(join(lockPath, "occupied"), "");
		const old = new Date(Date.now() - STALE_MS - 5_000);
		utimesSync(lockPath, old, old);
		const guard = guardLockRemoval(lockPath, STALE_MS);
		const error = await new Promise<NodeJS.ErrnoException | null>((settle) => guard.fs.rmdir(lockPath, settle));
		assert.ok(error);
		assert.equal(existsSync(takeoverMutexPath(lockPath)), false);
	});

	it("removes other directories directly (#5161)", async () => {
		const guard = guardLockRemoval(lockPath, STALE_MS);
		const other = join(directory, "other");
		mkdirSync(other);
		guardLockRemovalSync(lockPath, STALE_MS).fs.rmdirSync(other);
		assert.equal(existsSync(other), false);
		mkdirSync(other);
		const error = await new Promise<NodeJS.ErrnoException | null>((settle) => guard.fs.rmdir(other, settle));
		assert.equal(error, null);
		assert.equal(existsSync(other), false);
	});

	it("saves settings over a stale lock whose holder left no record, through the mutex (#5161)", () => {
		const agentDir = join(directory, "agent");
		mkdirSync(agentDir);
		writeFileSync(join(agentDir, "settings.json"), "{}");
		staleLock(join(agentDir, "settings.json.lock"));
		new FileSettingsStorage(join(directory, "project"), agentDir).withPrimaryWriteLock(
			"global",
			() => '{"theme":"dark"}',
		);
		assert.equal(existsSync(join(agentDir, "settings.json.lock")), false);
		assert.equal(existsSync(takeoverMutexPath(join(agentDir, "settings.json.lock"))), false);
	});

	it("saves a trust decision over a stale trust store lock, through the mutex (#5161)", () => {
		const agentDir = join(directory, "agent");
		mkdirSync(agentDir);
		staleLock(join(agentDir, "trust.json.lock"));
		new ProjectTrustStore(agentDir).set(join(directory, "project"), true);
		assert.equal(new ProjectTrustStore(agentDir).get(join(directory, "project")), true);
		assert.equal(existsSync(join(agentDir, "trust.json.lock")), false);
		assert.equal(existsSync(takeoverMutexPath(join(agentDir, "trust.json.lock"))), false);
	});
});

/** A takeover mutex another process took and named itself the owner of, `ageMs` ago. */
function mutexOf(owner: Record<string, unknown> | undefined, ageMs = 0): void {
	const mutex = takeoverMutexPath(lockPath);
	mkdirSync(mutex);
	if (owner !== undefined) writeFileSync(join(mutex, "owner"), JSON.stringify(owner));
	const at = new Date(Date.now() - ageMs);
	utimesSync(mutex, at, at);
}

describe("the directory takeover mutex, without the native lock (#5161)", () => {
	beforeEach(() => setNativeLocksForTesting(null));

	it("is never seen by another process with its owner empty or half written", async () => {
		const mutexPath = takeoverMutexPath(lockPath);
		const stop = join(directory, "stop");
		// Reads the owner as fast as it can until `stop` exists: a missing owner is fine, an unreadable one is torn.
		const reader = spawn(
			process.execPath,
			[
				"-e",
				`const fs = require("node:fs");
				const [owner, stop] = process.argv.slice(1);
				let owners = 0, torn = 0;
				while (!fs.existsSync(stop)) {
					let text;
					try { text = fs.readFileSync(owner).toString("utf8"); } catch { continue; }
					try { JSON.parse(text); owners++; } catch { torn++; }
				}
				console.log(JSON.stringify({ owners, torn }));`,
				join(mutexPath, "owner"),
				stop,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		let output = "";
		reader.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		const exited = new Promise<number | null>((resolve) => reader.once("exit", resolve));
		let taken = 0;
		try {
			await new Promise((resolve) => setTimeout(resolve, 200));
			for (const end = Date.now() + 2_000; Date.now() < end; ) {
				const mutex = takeTakeoverMutex(lockPath);
				if (mutex === undefined) continue;
				taken++;
				mutex.release();
			}
		} finally {
			// The reader stops by itself once `stop` exists, also when the loop above throws.
			writeFileSync(stop, "");
		}
		assert.equal(await exited, 0);
		const seen = JSON.parse(output) as { owners: number; torn: number };
		assert.ok(taken > 100, `took the mutex ${taken} times`);
		assert.ok(seen.owners > 0, "the reader saw an owner");
		assert.equal(seen.torn, 0, `the reader found the owner empty or half written ${seen.torn} times`);
	}, 30_000);

	it("is judged by its age only when it names no owner (#5161)", () => {
		mutexOf(undefined);
		assert.equal(takeTakeoverMutex(lockPath), undefined, "a fresh mutex that names no owner is kept");
		rmSync(takeoverMutexPath(lockPath), { recursive: true });
		mutexOf({ host: hostname(), pid: "1", id: "malformed" }, TAKEOVER_MUTEX_STALE_MS + 1_000);
		const mutex = takeTakeoverMutex(lockPath);
		assert.ok(mutex, "an old mutex whose owner cannot be read is stale");
		mutex.release();
		mutexOf({ host: hostname(), pid: exitedPid(), started: 1, id: "malformed" });
		assert.equal(takeTakeoverMutex(lockPath), undefined, "a malformed owner is no owner: the mutex is fresh");
		rmSync(takeoverMutexPath(lockPath), { recursive: true });
		mutexOf({ host: hostname(), pid: String(exitedPid()), id: "malformed" });
		assert.equal(takeTakeoverMutex(lockPath), undefined, "an owner whose pid is not a number is no owner");
		rmSync(takeoverMutexPath(lockPath), { recursive: true });
		mutexOf({ host: hostname(), pid: exitedPid() });
		assert.equal(takeTakeoverMutex(lockPath), undefined, "an owner without an id is no owner");
	});
});

describe("the advisory takeover mutex (#5193)", () => {
	it("waits for a held mutex only as long as it is given (#5193)", () => {
		const mutex = takeTakeoverMutex(lockPath);
		assert.ok(mutex);
		try {
			const started = Date.now();
			assert.equal(takeTakeoverMutex(lockPath, 100), undefined);
			const waited = Date.now() - started;
			assert.ok(waited >= 90 && waited < 5_000, `waited ${waited} ms`);
		} finally {
			mutex.release();
		}
	});

	it("removes the staging directories a killed native taker left, and never leaves a mutex without its owner (#5193)", () => {
		const leftover = `${takeoverMutexPath(lockPath)}.left-by-a-killed-taker.tmp`;
		mkdirSync(leftover);
		writeFileSync(join(leftover, "owner"), "{}");
		const mutex = takeTakeoverMutex(lockPath, 0);
		assert.ok(mutex);
		assert.equal(existsSync(leftover), false, "the leftover staging directory is removed");
		assert.ok(readFileSync(join(takeoverMutexPath(lockPath), "owner"), "utf8").includes(String(process.pid)));
		mutex.release();
		assert.deepEqual(
			readdirSync(directory).filter((name) => name.includes(".takeover") && !name.endsWith(".takeover.lock")),
			[],
			"nothing is left beside the advisory lock file",
		);
	});

	it("is not taken when its file cannot be opened (#5193)", () => {
		assert.equal(takeTakeoverMutex(join(directory, "gone", "settings.json.lock"), 0), undefined);
	});

	it("without the native lock, warns once and takes the directory mutex (#5193)", async () => {
		// Warnings earlier tests raised are delivered first.
		await new Promise((resolve) => setTimeout(resolve, 50));
		setNativeLocksForTesting(null);
		const warnings: string[] = [];
		const listen = (warning: Error) => warnings.push(warning.message);
		process.on("warning", listen);
		try {
			const first = takeTakeoverMutex(lockPath);
			assert.ok(first);
			assert.equal(existsSync(takeoverMutexPath(lockPath)), true);
			first.release();
			takeTakeoverMutex(lockPath)?.release();
			await new Promise((resolve) => setImmediate(resolve));
		} finally {
			process.off("warning", listen);
		}
		assert.equal(warnings.filter((message) => message.includes("#5193")).length, 1);
	});
});

/**
 * Another process whose native module is `binding`, as Bun loads it in place of the real one (`undefined`: it fails to
 * load), takes the takeover mutex twice and reports what it saw.
 */
function anotherProcessWithBinding(binding: string | undefined): { directory: boolean; warnings: number } {
	const module =
		binding === undefined
			? `() => { throw new Error("no binding"); }`
			: `() => ({ exports: ${binding}, loader: "object" })`;
	const script = `
		Bun.plugin({ setup(build) { build.module("@bastani/atomic-natives", ${module}); } });
		let warnings = 0;
		process.on("warning", (warning) => { if (warning.message.includes("#5193")) warnings++; });
		const { existsSync } = await import("node:fs");
		const { takeTakeoverMutex, takeoverMutexPath } = await import(${JSON.stringify(LOCK_TAKEOVER_MODULE)});
		const lockPath = ${JSON.stringify(lockPath)};
		const mutex = takeTakeoverMutex(lockPath);
		const directory = existsSync(takeoverMutexPath(lockPath));
		mutex?.release();
		takeTakeoverMutex(lockPath)?.release();
		setImmediate(() => console.log(JSON.stringify({ directory, warnings })));
	`;
	const result = spawnSync("bun", ["--eval", script], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { directory: boolean; warnings: number };
}

describe("a native module without the advisory lock (#5193)", () => {
	it("built before the lock, falls back to the directory mutex with one warning (#5193)", () => {
		assert.deepEqual(anotherProcessWithBinding("{ processCreationTime: () => null }"), {
			directory: true,
			warnings: 1,
		});
	});

	it("with only one of the lock's functions, falls back to the directory mutex (#5193)", () => {
		const lock = "tryAdvisoryLock: () => ({ release() {} })";
		const rename =
			'renameNoReplace: (from, to) => { const fs = require("node:fs"); if (fs.existsSync(to)) return false; fs.renameSync(from, to); return true; }';
		assert.deepEqual(anotherProcessWithBinding(`{ ${lock} }`), { directory: true, warnings: 1 });
		assert.deepEqual(anotherProcessWithBinding(`{ ${rename} }`), { directory: true, warnings: 1 });
		assert.deepEqual(anotherProcessWithBinding(`{ ${lock}, ${rename} }`), { directory: true, warnings: 0 });
	});

	it("that fails to load, falls back to the directory mutex with one warning (#5193)", () => {
		assert.deepEqual(anotherProcessWithBinding(undefined), { directory: true, warnings: 1 });
	});
});

describe("an advisory lock file that cannot be opened (#5193)", () => {
	it("falls back to the directory mutex, so a stale lock is still removed, and warns once naming the file (#5193)", async () => {
		await new Promise((resolve) => setTimeout(resolve, 50));
		staleLock(lockPath);
		// As left by one `sudo atomic`: a lock file this user may not open for writing.
		writeFileSync(takeoverLockPath(lockPath), "");
		chmodSync(takeoverLockPath(lockPath), 0o444);
		const warnings: string[] = [];
		const listen = (warning: Error) => warnings.push(warning.message);
		process.on("warning", listen);
		try {
			removeStaleLock(lockPath, STALE_MS);
			assert.equal(existsSync(lockPath), false, "the stale lock is removed under the directory mutex");
			const mutex = takeTakeoverMutex(lockPath, 0);
			assert.ok(mutex, "the takeover mutex is taken");
			mutex.release();
			assert.equal(existsSync(takeoverMutexPath(lockPath)), false, "the directory mutex is released");
			await new Promise((resolve) => setImmediate(resolve));
		} finally {
			process.off("warning", listen);
			chmodSync(takeoverLockPath(lockPath), 0o644);
		}
		const named = warnings.filter((message) => message.includes(takeoverLockPath(lockPath)));
		assert.equal(named.length, 1, JSON.stringify(warnings));
		assert.match(named[0]!, /remove|chown/i);
	});
});

describe("a moved-aside mutex that cannot be removed (#5193)", () => {
	// Windows ignores a directory's mode, and root may remove anything: neither can make the directory unremovable here.
	const cannotProtect = process.platform === "win32" || process.getuid?.() === 0;

	it.skipIf(cannotProtect)(
		"never fails the takeover, and warns once naming the directory and the fix (#5193)",
		async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			staleLock(lockPath);
			// A fallback holder run as another user, then killed: its owner file is in a directory this user cannot change.
			mutexOf({ host: hostname(), ...exitedProcess(), id: "root" });
			chmodSync(takeoverMutexPath(lockPath), 0o555);
			const warnings: string[] = [];
			const listen = (warning: Error) => warnings.push(warning.message);
			process.on("warning", listen);
			let asides: string[] = [];
			try {
				assert.doesNotThrow(() => removeStaleLock(lockPath, STALE_MS));
				assert.equal(existsSync(lockPath), false, "the stale lock is removed");
				asides = readdirSync(directory).filter((name) => name.endsWith(".dead"));
				const mutex = takeTakeoverMutex(lockPath, 0);
				assert.ok(mutex, "the takeover mutex is taken again");
				mutex.release();
				removeStaleLock(lockPath, STALE_MS);
				await new Promise((resolve) => setImmediate(resolve));
			} finally {
				process.off("warning", listen);
				for (const name of readdirSync(directory)) {
					if (name.includes(".takeover")) chmodSync(join(directory, name), 0o755);
				}
			}
			assert.equal(asides.length, 1, "the dead mutex is left aside");
			const named = warnings.filter((message) => message.includes(asides[0]!));
			assert.equal(named.length, 1, JSON.stringify(warnings));
			assert.match(named[0]!, /remove|chown/i);
		},
	);
});
