import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, it } from "vitest";
import { FileAuthStorageBackend } from "../src/core/auth-storage.ts";
import { REPLACED_FILE_READ_WAIT_MS } from "../src/core/replaced-file-read.ts";
import { FileSettingsStorage } from "../src/core/settings-storage.ts";

const posixOnly = process.platform === "win32" ? it.skip : it;

/** How long the stand-in save below keeps the file missing while it holds the file's lock. */
const SAVE_GAP_MS = 150;

let sandbox: string;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "atomic-save-gap-")));
});

afterEach(() => {
	rmSync(sandbox, { recursive: true, force: true });
});

/**
 * Stands in for a save on Windows whose rename over `path`, refused while a reader had it open, left the name missing
 * for a while: the save's lock is held and the file is away until the "rename" succeeds.
 */
function startSaveGap(path: string): { finishInWorker: () => Promise<void>; finishLater: () => NodeJS.Timeout } {
	const lockPath = `${path}.lock`;
	const away = `${path}.away`;
	mkdirSync(lockPath);
	renameSync(path, away);
	const finish = () => {
		renameSync(away, path);
		rmSync(lockPath, { recursive: true, force: true });
	};
	// A synchronous read blocks this thread, so a worker thread ends the gap.
	const finishInWorker = () =>
		new Promise<void>((resolve, reject) => {
			const worker = new Worker(
				`const { renameSync, rmSync } = require("node:fs");
				const { away, path, lockPath, afterMs } = require("node:worker_threads").workerData;
				setTimeout(() => { renameSync(away, path); rmSync(lockPath, { recursive: true, force: true }); }, afterMs);`,
				{ eval: true, workerData: { away, path, lockPath, afterMs: SAVE_GAP_MS } },
			);
			worker.once("error", reject);
			worker.once("exit", () => resolve());
		});
	return { finishInWorker, finishLater: () => setTimeout(finish, SAVE_GAP_MS) };
}

describe("a read without the save lock while another process saves the file (#4952)", () => {
	it("auth.json: a read that finds it missing waits for the save and returns the saved credentials", async () => {
		const authPath = join(sandbox, "auth.json");
		const saved = JSON.stringify({ anthropic: { type: "api_key", key: "sk-saved" } }, null, 2);
		writeFileSync(authPath, saved);
		const backend = new FileAuthStorageBackend(authPath, [authPath]);
		const gap = startSaveGap(authPath);
		const finished = gap.finishInWorker();
		try {
			assert.deepEqual(JSON.parse(backend.read() ?? "{}"), JSON.parse(saved));
		} finally {
			await finished;
		}
	});

	it("auth.json: an asynchronous read that finds it missing waits for the save and returns the saved credentials", async () => {
		const authPath = join(sandbox, "auth.json");
		const saved = JSON.stringify({ anthropic: { type: "api_key", key: "sk-saved" } }, null, 2);
		writeFileSync(authPath, saved);
		const backend = new FileAuthStorageBackend(authPath, [authPath]);
		const finish = startSaveGap(authPath).finishLater();
		try {
			assert.deepEqual(JSON.parse((await backend.readAsync()) ?? "{}"), JSON.parse(saved));
		} finally {
			clearTimeout(finish);
		}
	});

	it("settings.json: a read that finds it missing waits for the save and returns the saved settings", async () => {
		const agentDir = join(sandbox, "agent");
		mkdirSync(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		writeFileSync(settingsPath, '{ "theme": "saved" }');
		const storage = new FileSettingsStorage(join(sandbox, "project"), agentDir);
		const gap = startSaveGap(settingsPath);
		const finished = gap.finishInWorker();
		try {
			assert.deepEqual(storage.readLayers("global"), [{ path: settingsPath, content: '{ "theme": "saved" }' }]);
		} finally {
			await finished;
		}
	});

	it("settings.json: an asynchronous read that finds it missing waits for the save and returns the saved settings", async () => {
		const agentDir = join(sandbox, "agent");
		mkdirSync(agentDir);
		const settingsPath = join(agentDir, "settings.json");
		writeFileSync(settingsPath, '{ "theme": "saved" }');
		const storage = new FileSettingsStorage(join(sandbox, "project"), agentDir);
		const finish = startSaveGap(settingsPath).finishLater();
		try {
			assert.deepEqual(await storage.readLayersAsync("global"), [
				{ path: settingsPath, content: '{ "theme": "saved" }' },
			]);
		} finally {
			clearTimeout(finish);
		}
	});

	it("auth.json through a chain of links: a read waits for the save of the file the links name", async () => {
		const authPath = join(sandbox, "auth.json");
		const saved = JSON.stringify({ anthropic: { type: "api_key", key: "sk-saved" } }, null, 2);
		writeFileSync(authPath, saved);
		const hop = join(sandbox, "hop.json");
		const alias = join(sandbox, "alias.json");
		symlinkSync("auth.json", hop);
		symlinkSync("hop.json", alias);
		const backend = new FileAuthStorageBackend(alias, [alias]);
		const gap = startSaveGap(authPath);
		const finished = gap.finishInWorker();
		try {
			assert.deepEqual(JSON.parse(backend.read() ?? "{}"), JSON.parse(saved));
		} finally {
			await finished;
		}
		const finish = startSaveGap(authPath).finishLater();
		try {
			assert.deepEqual(JSON.parse((await backend.readAsync()) ?? "{}"), JSON.parse(saved));
		} finally {
			clearTimeout(finish);
		}
	});

	// Windows resolves a `..` in a link's target as text, before it follows the linked folder, so there the same link names
	// the auth.json beside alias.json, and the read looks for that file's lock, as the system does.
	posixOnly(
		"auth.json through a link whose target climbs out of a linked folder: a read waits for the save of that file",
		async () => {
			// alias.json -> via/../auth.json, and via -> storage/nested: the system finds storage/auth.json.
			const storage = join(sandbox, "storage");
			mkdirSync(join(storage, "nested"), { recursive: true });
			const authPath = join(storage, "auth.json");
			const credential = { type: "api_key", key: "sk-saved" };
			writeFileSync(authPath, JSON.stringify({ anthropic: credential }, null, 2));
			symlinkSync(join(storage, "nested"), join(sandbox, "via"), "dir");
			const alias = join(sandbox, "alias.json");
			// Not path.join, which would drop the climb before the system could follow the linked folder.
			symlinkSync(["via", "..", "auth.json"].join(sep), alias);
			const backend = new FileAuthStorageBackend(alias, [alias]);
			const gap = startSaveGap(authPath);
			const finished = gap.finishInWorker();
			try {
				assert.deepEqual(JSON.parse(backend.read() ?? "{}"), { anthropic: credential });
			} finally {
				await finished;
			}
			const finish = startSaveGap(authPath).finishLater();
			let seen: unknown;
			try {
				await backend.modifyProviderAsync("anthropic", async (current) => {
					seen = current;
					return current;
				});
			} finally {
				clearTimeout(finish);
			}
			assert.deepEqual(seen, credential);
		},
	);

	it("auth.json through a link: a provider's refresh during a save starts from the saved credential", async () => {
		const authPath = join(sandbox, "auth.json");
		const credential = { type: "api_key", key: "sk-saved" };
		writeFileSync(authPath, JSON.stringify({ anthropic: credential }, null, 2));
		const alias = join(sandbox, "alias.json");
		symlinkSync("auth.json", alias);
		const backend = new FileAuthStorageBackend(alias, [alias]);
		const finish = startSaveGap(authPath).finishLater();
		let seen: unknown;
		try {
			await backend.modifyProviderAsync("anthropic", async (current) => {
				seen = current;
				return current;
			});
		} finally {
			clearTimeout(finish);
		}
		assert.deepEqual(seen, credential);
	});

	it("one auth read waits for saves in progress no longer in all than one wait, however many files it merges", async () => {
		const primary = join(sandbox, "auth.json");
		const legacy = join(sandbox, "legacy-auth.json");
		for (const path of [primary, legacy]) {
			writeFileSync(path, "{}");
			startSaveGap(path);
		}
		const backend = new FileAuthStorageBackend(primary, [primary, legacy]);
		const started = performance.now();
		assert.equal(backend.read(), undefined);
		const elapsed = performance.now() - started;
		assert.ok(elapsed < REPLACED_FILE_READ_WAIT_MS * 1.5, `the read waited ${Math.round(elapsed)} ms`);
	});

	it("settings.json: a legacy layer is read at once, also when a lock folder sits beside it", async () => {
		const agentDir = join(sandbox, "agent");
		mkdirSync(agentDir);
		const legacy = join(sandbox, "legacy-settings.json");
		mkdirSync(`${legacy}.lock`);
		const now = new Date();
		utimesSync(`${legacy}.lock`, now, now);
		const storage = new FileSettingsStorage(join(sandbox, "project"), agentDir, {
			globalReadPaths: [join(agentDir, "settings.json"), legacy],
		});
		const started = performance.now();
		assert.deepEqual(storage.readLayers("global"), []);
		assert.deepEqual(await storage.readLayersAsync("global"), []);
		const elapsed = performance.now() - started;
		assert.ok(elapsed < 1_000, `reads took ${Math.round(elapsed)} ms`);
	});

	it("reads a missing auth.json or settings.json as missing at once when no save holds its lock", async () => {
		const agentDir = join(sandbox, "agent");
		mkdirSync(agentDir);
		const authPath = join(agentDir, "auth.json");
		const backend = new FileAuthStorageBackend(authPath, [authPath]);
		const storage = new FileSettingsStorage(join(sandbox, "project"), agentDir);
		const started = Date.now();
		assert.equal(backend.read(), undefined);
		assert.equal(await backend.readAsync(), undefined);
		assert.deepEqual(storage.readLayers("global"), []);
		assert.deepEqual(await storage.readLayersAsync("global"), []);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 1_000, `reads of missing files took ${elapsed} ms`);
	});
});
