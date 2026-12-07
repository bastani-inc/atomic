import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { loadSnapshotEncryptionKey } from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { SnapshotConfigError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const KEY_BASE64 = Buffer.from(KEY).toString("base64");

const folders: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
	const made = mkdtempSync(join(tmpdir(), "atomic-key-file-"));
	folders.push(made);
	return made;
}

function keyFile(dir: string, mode = 0o600): string {
	const path = join(dir, "snapshot.key");
	writeFileSync(path, KEY_BASE64, { mode });
	chmodSync(path, mode);
	return path;
}

async function refusal(keyFilePath: string): Promise<SnapshotConfigError> {
	const error = await loadSnapshotEncryptionKey({ mode: "aes-256-gcm", keyFile: keyFilePath }, {}).then(
		() => undefined,
		(e: unknown) => e,
	);
	assert.ok(error instanceof SnapshotConfigError, `expected a refusal, got ${String(error)}`);
	assert.equal(error.code, "invalid-setting");
	assert.equal(error.field, "snapshots.encryption.keyFile");
	assert.ok(!error.message.includes(KEY_BASE64), "the refusal never shows the key");
	return error;
}

// Mode, owner and links are checked on Linux and macOS, as for a host's secrets file.
describe.skipIf(process.platform === "win32")("the snapshots.encryption.keyFile setting", () => {
	test("loads the key from a regular file with mode 0600 that this user owns", async () => {
		const path = keyFile(folder());
		assert.deepEqual(await loadSnapshotEncryptionKey({ mode: "aes-256-gcm", keyFile: path }, {}), KEY);
	});

	for (const mode of [0o644, 0o640, 0o400]) {
		test(`refuses a key file with mode ${mode.toString(8)}, naming the file and the chmod that fixes it`, async () => {
			const path = keyFile(folder(), mode);
			const error = await refusal(path);
			assert.equal(
				error.summary,
				`Snapshot encryption key file "${path}", given as snapshots.encryption.keyFile, has mode ${mode.toString(8)}; it must be 600`,
			);
			assert.equal(error.hint, `Run \`chmod 600 ${path}\`.`);
		});
	}

	test("quotes a path the chmod fix would otherwise split", async () => {
		const dir = join(folder(), "my keys");
		mkdirSync(dir);
		const path = keyFile(dir, 0o644);
		assert.equal((await refusal(path)).hint, `Run \`chmod 600 '${path}'\`.`);
	});

	test("refuses a symbolic link, naming the file it points to", async () => {
		const dir = folder();
		const target = keyFile(dir);
		const link = join(dir, "link.key");
		symlinkSync(target, link);
		const error = await refusal(link);
		assert.equal(
			error.summary,
			`Snapshot encryption key file "${link}", given as snapshots.encryption.keyFile, is a symbolic link`,
		);
		// The hint names the file the link resolves to: on macOS that is under /private/var, since /var is a link.
		assert.equal(error.hint, `Set snapshots.encryption.keyFile to the file itself: ${realpathSync(target)}`);
	});

	test("refuses a folder", async () => {
		const dir = folder();
		const error = await refusal(dir);
		assert.equal(
			error.summary,
			`Snapshot encryption key file "${dir}", given as snapshots.encryption.keyFile, is not a regular file`,
		);
	});

	// /proc/self/mem is a regular 0600 file this process owns that opens, then fails every read from offset 0.
	test.skipIf(process.platform !== "linux")("refuses a key file that opens but can't be read", async () => {
		const error = await refusal("/proc/self/mem");
		assert.equal(
			error.summary,
			'Snapshot encryption key file "/proc/self/mem", given as snapshots.encryption.keyFile, could not be read',
		);
	});

	test("refuses a key file another user owns, naming the chown that fixes it", async () => {
		const path = keyFile(folder());
		vi.spyOn(process, "getuid").mockReturnValue(statSync(path).uid + 1);
		const error = await refusal(path);
		assert.equal(
			error.summary,
			`Snapshot encryption key file "${path}", given as snapshots.encryption.keyFile, is owned by another user`,
		);
		assert.equal(error.hint, `Run \`sudo chown ${userInfo().username} ${path}\` so that it is yours.`);
	});
});
