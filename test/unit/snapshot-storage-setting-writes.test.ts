import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";

const tempDirs: string[] = [];

/** A `file://` storage URL that names an absolute folder on this system: Windows needs a drive letter. */
function localStorage(name: string): string {
	return process.platform === "win32" ? `file:///C:/atomic/${name}` : `file:///srv/${name}`;
}

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("setting where snapshots are stored", () => {
	test("refuses a storage that is not a URL before writing it, and says which settings file and key it was for", () => {
		const settings = SettingsManager.inMemory();
		for (const scope of [undefined, "global", "project"] as const) {
			assert.throws(
				() => settings.setSnapshotStorageSettings({ storage: "not-a-url" }, scope),
				(error: unknown) => {
					const refused = error as { code?: string; source?: string; field?: string; message?: string };
					assert.equal(refused.code, "bad-storage-url");
					assert.equal(refused.source, scope ?? "global");
					assert.equal(refused.field, "snapshots.storage");
					assert.match(refused.message ?? "", /^Snapshot storage URL must have the form <scheme>:\/\/<location>/);
					return true;
				},
			);
		}
		assert.equal(settings.getGlobalSettings().snapshots, undefined, "nothing was written to the global settings");
		assert.equal(settings.getProjectSettings().snapshots, undefined, "nothing was written to the project settings");
	});

	test("writes a storage URL to the settings file the scope names", () => {
		const settings = SettingsManager.inMemory();
		settings.setSnapshotStorageSettings({ storage: localStorage("snapshots") });
		settings.setSnapshotStorageSettings({ storage: localStorage("project-snapshots") }, "project");
		assert.equal(settings.getGlobalSettings().snapshots?.storage, localStorage("snapshots"));
		assert.equal(settings.getProjectSettings().snapshots?.storage, localStorage("project-snapshots"));
	});

	test("whenever an SDK patch's storage stops being a URL, the refusal still names the settings file and key", () => {
		// A patch's storage can be a getter, read each time the method looks at it: it gives a URL for the first `urlReads`
		// reads and then something that isn't one. Whatever the method reads when, it writes a URL or refuses, by name.
		for (const scope of ["global", "project"] as const) {
			for (let urlReads = 0; urlReads <= 8; urlReads++) {
				const settings = SettingsManager.inMemory();
				let reads = 0;
				const patch = {
					get storage(): string {
						reads += 1;
						return reads <= urlReads ? localStorage("snapshots") : "not-a-url";
					},
				};
				const where = `${scope} settings, a URL for ${urlReads} reads`;
				let refused: { code?: string; source?: string; field?: string } | undefined;
				try {
					settings.setSnapshotStorageSettings(patch, scope);
				} catch (error) {
					refused = error as typeof refused;
				}
				const written = (scope === "project" ? settings.getProjectSettings() : settings.getGlobalSettings())
					.snapshots;
				if (refused === undefined) {
					assert.equal(written?.storage, localStorage("snapshots"), where);
				} else {
					assert.deepEqual(
						{ code: refused.code, source: refused.source, field: refused.field },
						{ code: "bad-storage-url", source: scope, field: "snapshots.storage" },
						where,
					);
					assert.equal(written, undefined, `${where}: nothing was written`);
				}
			}
		}
	});

	test("reports a storage that is not a URL before a project that isn't trusted", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-storage-setting-untrusted-"));
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		const settings = await SettingsManager.createAsync(cwd, agentDir, { projectTrusted: false });
		assert.throws(
			() => settings.setSnapshotStorageSettings({ storage: "not-a-url" }, "project", { persist: false }),
			(error: unknown) => (error as { code?: string }).code === "bad-storage-url",
		);
		assert.throws(
			() =>
				settings.setSnapshotStorageSettings({ storage: localStorage("snapshots") }, "project", { persist: false }),
			/^Error: Project is not trusted; refusing to write project settings$/,
		);
	});
});
