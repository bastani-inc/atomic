import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { collectStorageStatus } from "../../packages/coding-agent/src/core/storage/storage-status.js";
import { makeTempDirectory, writeFileEnsuringDir } from "../helpers/runtime.js";

const CONTROL = Symbol.for("atomic.test.storage-status-late-open");

interface Control {
	/** Settles when the test lets the adapter's open finish. */
	gate: Promise<void>;
	opened: number;
	closed: number;
}

/** An adapter whose open finishes only when the test lets it, and which counts the databases it opened and closed. */
const ADAPTER_SOURCE = `import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
const control = () => globalThis[Symbol.for("atomic.test.storage-status-late-open")];
export default {
	atomicStorageAdapter: 1,
	async openDatabase(options) {
		await control().gate;
		const database = await openNodeSqliteDatabase(String(options.path));
		control().opened++;
		const close = database.close.bind(database);
		database.close = async () => {
			await close();
			control().closed++;
		};
		return database;
	},
};
`;

afterEach(() => {
	delete (globalThis as Record<symbol, unknown>)[CONTROL];
	vi.unstubAllEnvs();
});

test("a storage probe that timed out closes the database its open returns later", async () => {
	const home = makeTempDirectory("storage-status-late-open-");
	const agentDir = join(home, "agent");
	const adapter = join(home, "adapter.mjs");
	await writeFileEnsuringDir(join(agentDir, "settings.json"), JSON.stringify({}));
	await writeFileEnsuringDir(adapter, ADAPTER_SOURCE);
	const gate = Promise.withResolvers<void>();
	const control: Control = { gate: gate.promise, opened: 0, closed: 0 };
	(globalThis as Record<symbol, unknown>)[CONTROL] = control;
	vi.stubEnv("ATOMIC_SESSIONS_STORAGE", JSON.stringify({ adapter, options: { path: join(home, "store.sqlite") } }));
	try {
		const status = await collectStorageStatus({ cwd: home, agentDir, probe: true, probeTimeoutMs: 100 });
		const sessions = status.domains.find((entry) => entry.domain === "sessions");
		assert.equal(sessions?.probe?.connection.status, "failed", JSON.stringify(sessions));
		assert.match(String(sessions?.probe?.connection.detail), /did not answer/);

		// The open finishes after the probe gave up on it: the database it returns is closed, not left open.
		gate.resolve();
		for (let waited = 0; control.closed < control.opened || control.opened === 0; waited += 10) {
			assert.ok(waited < 10_000, `opened ${control.opened}, closed ${control.closed}`);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(control.closed, control.opened);
	} finally {
		gate.resolve();
		// On Windows an open file keeps its folder from being removed.
		rmSync(home, { recursive: true, force: true });
	}
});
