import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import {
	recordStorageCleanupNotice,
	takeStorageCleanupNotices,
} from "../../packages/coding-agent/src/core/storage/storage-cleanup-notice.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const MIB = 1024 * 1024;

let root: string;
let agentDir: string;
let notices: string;

beforeEach(() => {
	root = makeTempDirectory("storage-cleanup-notice-");
	agentDir = join(root, "home", "agent");
	notices = join(agentDir, "storage-notices");
});

afterEach(() => {
	removeTempDirectory(root);
});

/** The name a store's notice files share: the first 24 hex digits of the SHA-256 of its location. */
function nameOf(location: string): string {
	return createHash("sha256").update(location).digest("hex").slice(0, 24);
}

describe("recording the notice about free space the old-data cleanup left", () => {
	test("records nothing under 32 MB, and records exactly 32 MB", async () => {
		assert.equal(await recordStorageCleanupNotice(agentDir, "/stores/a.sqlite", 32 * MIB - 1), false);
		assert.equal(existsSync(notices), false, "nothing is written under the threshold");
		assert.equal(await recordStorageCleanupNotice(agentDir, "/stores/a.sqlite", 32 * MIB), true);
	});

	test("writes one private file per store, named for its location, holding the location and size", async () => {
		assert.equal(await recordStorageCleanupNotice(agentDir, "/stores/a.sqlite", 40 * MIB), true);
		assert.equal(await recordStorageCleanupNotice(agentDir, "/stores/b.sqlite", 50 * MIB), true);
		assert.deepEqual(
			readdirSync(notices).sort(),
			[`${nameOf("/stores/a.sqlite")}.cleanup.json`, `${nameOf("/stores/b.sqlite")}.cleanup.json`].sort(),
		);
		const file = join(notices, `${nameOf("/stores/a.sqlite")}.cleanup.json`);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { location: "/stores/a.sqlite", bytes: 40 * MIB });
		if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
	});
});

describe("taking the notices at startup", () => {
	test("shows a notice once, leaves a shown marker for its store, and records none again for that store", async () => {
		await recordStorageCleanupNotice(agentDir, "/stores/a.sqlite", 40 * MIB);
		assert.equal(takeStorageCleanupNotices(agentDir, "linux").length, 1);
		const name = nameOf("/stores/a.sqlite");
		assert.deepEqual(readdirSync(notices), [`${name}.cleanup.shown`], "the pending file is gone, the marker stays");
		assert.deepEqual(takeStorageCleanupNotices(agentDir, "linux"), []);
		assert.equal(await recordStorageCleanupNotice(agentDir, "/stores/a.sqlite", 40 * MIB), false);
		assert.equal(
			await recordStorageCleanupNotice(agentDir, "/stores/b.sqlite", 40 * MIB),
			true,
			"another store still gets one",
		);
	});

	test("drops a notice another start already showed, without showing it again", async () => {
		await recordStorageCleanupNotice(agentDir, "/stores/a.sqlite", 40 * MIB);
		const name = nameOf("/stores/a.sqlite");
		writeFileSync(join(notices, `${name}.cleanup.shown`), "");
		assert.deepEqual(takeStorageCleanupNotices(agentDir, "linux"), []);
		assert.equal(existsSync(join(notices, `${name}.cleanup.json`)), false);
	});

	test("keeps a notice for a later start when its marker can't be claimed, and shows nothing", async () => {
		await recordStorageCleanupNotice(agentDir, "/stores/a.sqlite", 40 * MIB);
		const name = nameOf("/stores/a.sqlite");
		mkdirSync(join(notices, `${name}.cleanup.shown`));
		assert.deepEqual(takeStorageCleanupNotices(agentDir, "linux"), []);
		assert.equal(existsSync(join(notices, `${name}.cleanup.json`)), true);
	});

	test("ignores files that aren't pending notices, and notices whose fields have the wrong types", () => {
		mkdirSync(notices, { recursive: true });
		const valid = JSON.stringify({ location: "/stores/a.sqlite", bytes: 40 * MIB });
		writeFileSync(join(notices, "other.json"), valid);
		writeFileSync(join(notices, `${nameOf("/x")}.cleanup.json`), JSON.stringify({ location: "/x", bytes: "40" }));
		writeFileSync(join(notices, `${nameOf("/y")}.cleanup.json`), JSON.stringify({ location: 7, bytes: 40 * MIB }));
		writeFileSync(join(notices, `${nameOf("/z")}.cleanup.json`), JSON.stringify({ bytes: 40 * MIB }));
		assert.deepEqual(takeStorageCleanupNotices(agentDir, "linux"), []);
		assert.equal(readdirSync(notices).filter((entry) => entry.endsWith(".cleanup.shown")).length, 0);
	});
});
