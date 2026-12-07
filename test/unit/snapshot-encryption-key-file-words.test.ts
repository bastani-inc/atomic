/**
 * What a refused snapshots.encryption.keyFile tells the person who set it, beyond the cases
 * snapshot-encryption-key-file.test.ts covers: a missing file, a dangling link, a folder, a named pipe and a path with a
 * quote in it. Reading a key file never leaves the file open, and on Windows it isn't held to the POSIX mode and owner.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	constants,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { loadSnapshotEncryptionKey } from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { SnapshotConfigError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";

const KEY = Uint8Array.from({ length: 32 }, (_, index) => 32 - index);
const KEY_BASE64 = Buffer.from(KEY).toString("base64");

const folders: string[] = [];
const pipes: string[] = [];
afterEach(() => {
	// A read that waits on a named pipe is let go by opening its other end.
	for (const pipe of pipes.splice(0)) {
		try {
			closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
		} catch {}
	}
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(name = "atomic-key-file-words-"): string {
	const made = mkdtempSync(join(tmpdir(), name));
	folders.push(made);
	return made;
}

function keyFile(dir: string, mode = 0o600): string {
	const path = join(dir, "snapshot.key");
	writeFileSync(path, KEY_BASE64, { mode });
	chmodSync(path, mode);
	return path;
}

const load = (keyFilePath: string) => loadSnapshotEncryptionKey({ mode: "aes-256-gcm", keyFile: keyFilePath }, {});

async function refusal(keyFilePath: string): Promise<SnapshotConfigError> {
	const error = await load(keyFilePath).then(
		() => undefined,
		(e: unknown) => e,
	);
	assert.ok(error instanceof SnapshotConfigError, `expected a refusal, got ${String(error)}`);
	assert.equal(error.field, "snapshots.encryption.keyFile");
	return error;
}

/** Whether `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settled = await Promise.race([
		promise.then(
			() => true,
			() => true,
		),
		new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), ms);
		}),
	]);
	clearTimeout(timer);
	return settled;
}

describe("a key file that can't be read", () => {
	test("a missing file is reported as unreadable, with the fix and the error behind it", async () => {
		const path = join(folder(), "absent.key");
		const error = await refusal(path);
		assert.equal(
			error.summary,
			`Snapshot encryption key file "${path}", given as snapshots.encryption.keyFile, could not be read`,
		);
		assert.equal(error.hint, "Verify the key file exists and is readable by this user, with mode 0600.");
		assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
	});
});

// Links, named pipes and the mode are checked on Linux and macOS, as for a host's secrets file.
describe.skipIf(process.platform === "win32")("a key file that isn't the key itself", () => {
	test("a link to nothing is refused as a link, telling the person to name the key file itself", async () => {
		const dir = folder();
		const link = join(dir, "dangling.key");
		symlinkSync(join(dir, "gone.key"), link);
		const error = await refusal(link);
		assert.equal(
			error.summary,
			`Snapshot encryption key file "${link}", given as snapshots.encryption.keyFile, is a symbolic link`,
		);
		assert.equal(error.hint, "Set snapshots.encryption.keyFile to the key file itself, not a link to it.");
	});

	test("a folder is refused, telling the person to point the setting at the key file", async () => {
		const dir = folder();
		const error = await refusal(dir);
		assert.equal(
			error.summary,
			`Snapshot encryption key file "${dir}", given as snapshots.encryption.keyFile, is not a regular file`,
		);
		assert.equal(error.hint, "Point snapshots.encryption.keyFile at the key file.");
	});

	test("a named pipe is refused at once, never waited on for a writer", async () => {
		const pipe = join(folder(), "snapshot.key");
		execFileSync("mkfifo", ["-m", "600", pipe]);
		pipes.push(pipe);
		const loading = refusal(pipe);
		assert.equal(await settlesWithin(loading, 3_000), true, "the key file load waits on the pipe");
		assert.equal(
			(await loading).summary,
			`Snapshot encryption key file "${pipe}", given as snapshots.encryption.keyFile, is not a regular file`,
		);
	});

	test("a quote in the path is escaped in the chmod that fixes the mode", async () => {
		const base = folder();
		const dir = join(base, "it's keys");
		mkdirSync(dir);
		const path = keyFile(dir, 0o644);
		assert.equal((await refusal(path)).hint, `Run \`chmod 600 '${base}/it'\\''s keys/snapshot.key'\`.`);
	});
});

// /proc/self/fd lists what this process holds open.
describe.skipIf(process.platform !== "linux")("reading a key file", () => {
	const heldOpen = (path: string): boolean =>
		readdirSync("/proc/self/fd").some((fd) => {
			try {
				return readlinkSync(`/proc/self/fd/${fd}`) === path;
			} catch {
				return false;
			}
		});

	test("closes the file after loading the key and after refusing it", async () => {
		const loaded = realpathSync(keyFile(folder()));
		assert.deepEqual(await load(loaded), KEY);
		assert.equal(heldOpen(loaded), false, "the key file stays open after its key is loaded");

		const refused = realpathSync(keyFile(folder(), 0o644));
		await refusal(refused);
		assert.equal(heldOpen(refused), false, "the key file stays open after it is refused");
	});
});

// Windows has no POSIX mode or owner for a file, so the key file isn't held to mode 0600.
describe.skipIf(process.platform !== "win32")("a key file on Windows", () => {
	test("loads with the file's default permissions", async () => {
		const path = join(folder(), "snapshot.key");
		writeFileSync(path, KEY_BASE64);
		assert.deepEqual(await load(path), KEY);
	});
});
