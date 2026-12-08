import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { SnapshotConfigError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Folders {
	readonly agentDir: string;
	readonly cwd: string;
	readonly globalFile: string;
	readonly projectFile: string;
}

function folders(options: { readonly trusted?: boolean } = {}): Folders {
	const root = mkdtempSync(join(tmpdir(), "atomic-snapshot-settings-writes-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".atomic"), { recursive: true });
	const globalFile = join(agentDir, "settings.json");
	if (options.trusted) writeFileSync(globalFile, JSON.stringify({ defaultProjectTrust: "always" }));
	return { agentDir, cwd, globalFile, projectFile: join(cwd, ".atomic", "settings.json") };
}

function snapshotsIn(file: string): unknown {
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { snapshots?: unknown }).snapshots : undefined;
}

describe("writing snapshot settings", () => {
	test("on, storage and chain are written to the global file, the storage in its canonical form", async () => {
		const f = folders();
		const settings = SettingsManager.create(f.cwd, f.agentDir);
		settings.setSnapshotStorageSettings({ on: true, storage: "  s3://bucket/prefix  ", chain: "c1" });
		await settings.flush();
		assert.deepEqual(snapshotsIn(f.globalFile), { on: true, storage: "s3://bucket/prefix", chain: "c1" });
		assert.equal(snapshotsIn(f.projectFile), undefined);
	});

	test("null removes the storage or the chain, and a field left out is kept", async () => {
		const f = folders();
		writeFileSync(f.globalFile, JSON.stringify({ snapshots: { on: true, storage: "s3://bucket/p", chain: "c1" } }));
		const settings = SettingsManager.create(f.cwd, f.agentDir);
		settings.setSnapshotStorageSettings({ chain: null });
		await settings.flush();
		assert.deepEqual(snapshotsIn(f.globalFile), { on: true, storage: "s3://bucket/p" });
		settings.setSnapshotStorageSettings({ storage: null });
		await settings.flush();
		assert.deepEqual(snapshotsIn(f.globalFile), { on: true });
	});

	test("turning snapshots on or off keeps the 0.10 enabled key like any other key it doesn't change", async () => {
		const f = folders();
		writeFileSync(f.globalFile, JSON.stringify({ snapshots: { enabled: true } }));
		const settings = SettingsManager.create(f.cwd, f.agentDir);
		settings.setSnapshotStorageSettings({ chain: "c2" });
		await settings.flush();
		assert.deepEqual(snapshotsIn(f.globalFile), { enabled: true, chain: "c2" });
		settings.setSnapshotStorageSettings({ on: false });
		await settings.flush();
		assert.deepEqual(snapshotsIn(f.globalFile), { enabled: true, chain: "c2", on: false });
	});

	test("a storage value that isn't a storage URL is refused before anything is written, naming the file's layer", async () => {
		for (const scope of ["global", "project"] as const) {
			const f = folders({ trusted: true });
			const settings = SettingsManager.create(f.cwd, f.agentDir);
			assert.throws(
				() => settings.setSnapshotStorageSettings({ on: true, storage: "postgres://db/x" }, scope),
				(error: unknown) =>
					error instanceof SnapshotConfigError &&
					error.code === "bad-storage-url" &&
					error.source === scope &&
					error.field === "snapshots.storage",
				scope,
			);
			await settings.flush();
			assert.equal(snapshotsIn(scope === "global" ? f.globalFile : f.projectFile), undefined, scope);
		}
	});

	test("the project scope writes a trusted project's file and refuses an untrusted one", async () => {
		const trusted = folders({ trusted: true });
		const settings = SettingsManager.create(trusted.cwd, trusted.agentDir);
		settings.setSnapshotStorageSettings({ on: true, storage: "gs://bucket/p" }, "project");
		await settings.flush();
		assert.deepEqual(snapshotsIn(trusted.projectFile), { on: true, storage: "gs://bucket/p" });
		assert.equal(snapshotsIn(trusted.globalFile), undefined);

		const untrusted = folders();
		const refusing = SettingsManager.create(untrusted.cwd, untrusted.agentDir, { projectTrusted: false });
		assert.throws(
			() => refusing.setSnapshotStorageSettings({ on: true }, "project"),
			/Project is not trusted; refusing to write project settings/u,
		);
		assert.throws(
			() => refusing.setSnapshotStorageSettings({ on: true }, "project", { persist: false }),
			/Project is not trusted; refusing to write project settings/u,
		);
		assert.equal(snapshotsIn(untrusted.projectFile), undefined);
	});

	test("with persist false the change applies to this run only and no file is written", async () => {
		for (const scope of ["global", "project"] as const) {
			const f = folders({ trusted: true });
			const settings = SettingsManager.create(f.cwd, f.agentDir);
			settings.setSnapshotStorageSettings({ on: true, storage: "s3://bucket/run-only", chain: "c3" }, scope, {
				persist: false,
			});
			await settings.flush();
			assert.equal(snapshotsIn(scope === "global" ? f.globalFile : f.projectFile), undefined, scope);
			const config = settings.getSnapshotStorageConfig({ env: {}, cwd: f.cwd, agentDir: f.agentDir });
			assert.deepEqual(
				[config.on, config.onSource, config.storage, config.storageSource, config.chain],
				[true, scope, "s3://bucket/run-only", scope, "c3"],
				scope,
			);
			assert.deepEqual(settings.getSnapshotsOnRequest({ env: {} }), { on: true, source: scope });
		}
	});
});
