import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	initSnapshotWorktree,
	listSnapshotGenerations,
	restoreSnapshotInternal,
	type SnapshotSaveEvent,
	saveSnapshot,
	saveSnapshotInternal,
	toSnapshotError,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	loadNativeBlockdiff,
	type NativeBlockdiffBinding,
} from "../../packages/coding-agent/src/core/snapshots/native-blockdiff.js";
import {
	assertNoSecretsInChangedRanges,
	readSecretScanValues,
} from "../../packages/coding-agent/src/core/snapshots/secret-scan.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	type MockMountOptions,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "host-guards";
const SECRET = "ghs_hostguard_7f3a9c21d0b84e56";

function writeBytes(path: string, offset: number, bytes: Buffer): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, bytes, 0, bytes.length, offset);
	} finally {
		closeSync(fd);
	}
}

/** A value's bytes as a program on the guest would store it: UTF-8, or UTF-16 in either byte order. */
const ENCODINGS = {
	"UTF-8": (text: string) => Buffer.from(text, "utf8"),
	"UTF-16LE": (text: string) => Buffer.from(text, "utf16le"),
	"UTF-16BE": (text: string) => Buffer.from(text, "utf16le").swap16(),
} as const;

function writeSecretsFile(dir: string, values: readonly unknown[], mode = 0o600): string {
	const path = join(dir, `secrets-${Math.random().toString(16).slice(2)}.json`);
	writeFileSync(path, JSON.stringify({ values }), { mode });
	chmodSync(path, mode);
	return path;
}

/** A secrets file holding exactly `text`, mode 0600. */
function writeRawSecretsFile(dir: string, text: string): string {
	const path = join(dir, `secrets-${Math.random().toString(16).slice(2)}.json`);
	writeFileSync(path, text, { mode: 0o600 });
	chmodSync(path, 0o600);
	return path;
}

/** `count` different values, each one a whole credential of 18 bytes. */
function manyValues(count: number): string[] {
	return Array.from({ length: count }, (_, i) => `ghs_value_${String(i).padStart(8, "0")}`);
}

function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

async function savedChain(mockOptions: MockMountOptions = {}, extraSettings: object = {}) {
	const sandbox = createSnapshotSandbox("atomic-host-guards-");
	const mock = createMockMount(mockOptions);
	const snapshots = snapshotSettings(sandbox, mock.controller, extraSettings);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, mock, common, mountA, imageA: init.imagePath };
}

async function headGeneration(env: Awaited<ReturnType<typeof savedChain>>): Promise<number | undefined> {
	return (await listSnapshotGenerations({ cwd: env.mountA, chain: CHAIN, ...env.common })).head?.generation;
}

describe("the secrets file a host passes to save", () => {
	test("reads a 0600 file it owns, keeping every value in the file's order", async () => {
		const sandbox = createSnapshotSandbox();
		const values = await readSecretScanValues(writeSecretsFile(sandbox.root, [SECRET, "second-value", SECRET]));
		assert.deepEqual(
			values.map((v) => v.toString("utf8")),
			[SECRET, "second-value", SECRET],
		);
	});

	// Mode, owner and links are checked on Linux and macOS.
	const onWindows = process.platform === "win32";
	const refusals: readonly {
		readonly name: string;
		readonly make: (dir: string) => string;
		readonly why: RegExp;
		readonly posix?: true;
	}[] = [
		{
			name: "a file others can read",
			make: (dir) => writeSecretsFile(dir, [SECRET], 0o644),
			why: /mode is 644/u,
			posix: true,
		},
		{
			name: "a symbolic link",
			posix: true,
			make: (dir) => {
				const link = join(dir, "link.json");
				symlinkSync(writeSecretsFile(dir, [SECRET]), link);
				return link;
			},
			why: /symbolic link/u,
		},
		{ name: "a missing file", make: (dir) => join(dir, "absent.json"), why: /doesn't exist/u },
		{
			// JSON can carry half of a UTF-16 surrogate pair, which has no UTF-8 form, so no form the scan matches is the value.
			name: "a value with an unpaired surrogate",
			make: (dir) => writeSecretsFile(dir, [SECRET, "half-\ud800-of-a-pair"]),
			why: /value #2 is not valid Unicode text/u,
		},
		{
			name: "a path through a file, which can't be opened",
			posix: true,
			make: (dir) => join(writeSecretsFile(dir, [SECRET]), "values.json"),
			why: /: it can't be opened \(ENOTDIR\)\. Nothing was saved\.$/u,
		},
		{
			name: "a file larger than 1 MiB",
			make: (dir) => {
				const path = writeSecretsFile(dir, [SECRET]);
				appendFileSync(path, " ".repeat(1024 * 1024));
				return path;
			},
			why: /: it is larger than 1048576 bytes\. Nothing was saved\.$/u,
		},
		{ name: "an empty list", make: (dir) => writeSecretsFile(dir, []), why: /list is empty/u },
		{
			name: "an empty value",
			make: (dir) => writeSecretsFile(dir, [SECRET, ""]),
			why: /: value #2 is not a non-empty string\. Nothing was saved\.$/u,
		},
		{
			name: "a value that isn't a string",
			make: (dir) => writeSecretsFile(dir, [SECRET, 12345678]),
			why: /: value #2 is not a non-empty string\. Nothing was saved\.$/u,
		},
		...(
			[
				["JSON null", "null"],
				["a list rather than an object", JSON.stringify([SECRET])],
				["an object without a values list", JSON.stringify({ value: [SECRET] })],
				["an object whose values aren't a list", JSON.stringify({ values: SECRET })],
			] as const
		).map(([name, text]) => ({
			name,
			make: (dir: string) => writeRawSecretsFile(dir, text),
			why: /: it has no "values" list\. Nothing was saved\.$/u,
		})),
		{
			name: "more than 4096 values",
			make: (dir) => writeSecretsFile(dir, manyValues(4097)),
			why: /: it lists more than 4096 values\. Nothing was saved\.$/u,
		},
		{
			name: "a value longer than 64 KiB",
			make: (dir) => writeSecretsFile(dir, [SECRET, "v".repeat(64 * 1024 + 1)]),
			why: /: value #2 is longer than 65536 bytes\. Nothing was saved\.$/u,
		},
		{
			name: "a value too short to tell from ordinary data",
			make: (dir) => writeSecretsFile(dir, [SECRET, "1234567"]),
			why: /value #2 is shorter than 8 bytes/u,
		},
		{
			// Nine bytes in UTF-8, but six in UTF-16, and four characters in some of its base64 forms.
			name: "a value that is shorter than 8 bytes in UTF-16",
			make: (dir) => writeSecretsFile(dir, [SECRET, "漢字漢"]),
			why: /value #2 would be looked for as fewer than 8 bytes in its UTF-16LE form, so ordinary data in any image could match it; list longer values\. Nothing was saved\.$/u,
		},
		{
			name: "text that is not JSON",
			make: (dir) => {
				const path = join(dir, "plain.txt");
				writeFileSync(path, SECRET, { mode: 0o600 });
				return path;
			},
			why: /not JSON/u,
		},
	];
	test.skipIf(process.platform === "win32")(
		"refuses a named pipe nobody writes to at once, without waiting for a writer",
		async () => {
			const sandbox = createSnapshotSandbox();
			const fifo = join(sandbox.root, "secrets.fifo");
			execFileSync("mkfifo", ["-m", "600", fifo]);
			const outcome = await Promise.race([
				readSecretScanValues(fifo).then(
					() => "read",
					(e: unknown) => toSnapshotError(e),
				),
				new Promise<string>((resolveLater) => setTimeout(() => resolveLater("still waiting"), 5_000).unref()),
			]);
			assert.ok(typeof outcome !== "string", `expected a refusal, got: ${String(outcome)}`);
			assert.equal(outcome.code, "invalid-setting");
			assert.match(outcome.message, /not a regular file/u);
		},
	);

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"refuses a file it may not read as permission denied, not as a link",
		async () => {
			const sandbox = createSnapshotSandbox();
			const path = writeSecretsFile(sandbox.root, [SECRET], 0o000);
			const error = await readSecretScanValues(path).then(
				() => undefined,
				(e: unknown) => toSnapshotError(e),
			);
			assert.equal(
				error?.message,
				`The secrets file "${path}" can't be used: permission denied. Nothing was saved.`,
			);
		},
	);

	test("reads a value outside ASCII that is at least 8 bytes in every form the scan looks for", async () => {
		const sandbox = createSnapshotSandbox();
		// Eight bytes in UTF-8 and in UTF-16, and at least eight characters in each base64 form.
		const values = await readSecretScanValues(writeSecretsFile(sandbox.root, ["ЖЖЖЖ"]));
		assert.deepEqual(
			values.map((v) => v.toString("utf8")),
			["ЖЖЖЖ"],
		);
	});

	test("reads a file of exactly 1 MiB, the most it reads", async () => {
		const sandbox = createSnapshotSandbox();
		const path = writeSecretsFile(sandbox.root, [SECRET]);
		appendFileSync(path, " ".repeat(1024 * 1024 - statSync(path).size));
		assert.equal(statSync(path).size, 1024 * 1024);
		const values = await readSecretScanValues(path);
		assert.deepEqual(
			values.map((v) => v.toString("utf8")),
			[SECRET],
		);
	});

	test("reads 4096 values, the most a file may list, and a value of exactly 64 KiB", async () => {
		const sandbox = createSnapshotSandbox();
		const values = [...manyValues(4095), "v".repeat(64 * 1024)];
		const read = await readSecretScanValues(writeSecretsFile(sandbox.root, values));
		assert.equal(read.length, 4096);
		assert.deepEqual(
			read.map((v) => v.toString("utf8")),
			values,
		);
	});

	test.skipIf(process.platform === "win32")(
		"refuses a file owned by another account than the one Atomic runs as",
		async () => {
			const sandbox = createSnapshotSandbox();
			const path = writeSecretsFile(sandbox.root, [SECRET]);
			// As root, or with an access list that lets it read, Atomic could open another account's file.
			const owner = statSync(path).uid;
			const getuid = vi.spyOn(process, "getuid").mockReturnValue(owner + 1);
			try {
				const error = await readSecretScanValues(path).then(
					() => undefined,
					(e: unknown) => toSnapshotError(e),
				);
				assert.equal(
					error?.message,
					`The secrets file "${path}" can't be used: it is owned by another user. Nothing was saved.`,
				);
			} finally {
				getuid.mockRestore();
			}
		},
	);

	test.skipIf(process.platform !== "win32")(
		"refuses a file Windows won't let it read as permission denied",
		async (context) => {
			const sandbox = createSnapshotSandbox();
			const path = writeSecretsFile(sandbox.root, [SECRET]);
			const account = execFileSync("whoami", { encoding: "utf8" }).trim();
			execFileSync("icacls", [path, "/deny", `${account}:(R)`]);
			try {
				// An account with the backup privilege turned on reads past the access list, as root does on Linux.
				let readable = true;
				try {
					closeSync(openSync(path, "r"));
				} catch {
					readable = false;
				}
				if (readable) context.skip("this account reads past a file's access list");
				const error = await readSecretScanValues(path).then(
					() => undefined,
					(e: unknown) => toSnapshotError(e),
				);
				assert.equal(
					error?.message,
					`The secrets file "${path}" can't be used: permission denied. Nothing was saved.`,
				);
			} finally {
				execFileSync("icacls", [path, "/remove:d", account]);
			}
		},
	);

	test.skipIf(process.platform !== "linux")(
		"leaves the secrets file closed, whether it reads it or refuses it",
		async () => {
			const sandbox = createSnapshotSandbox();
			const good = writeSecretsFile(sandbox.root, [SECRET]);
			const bad = writeRawSecretsFile(sandbox.root, "null");
			// /proc shows each descriptor's file by its path with every link resolved.
			const files = [realpathSync(good), realpathSync(bad)];
			await readSecretScanValues(good);
			await readSecretScanValues(bad).catch(() => {});
			const open = readdirSync("/proc/self/fd").flatMap((fd) => {
				try {
					const target = readlinkSync(join("/proc/self/fd", fd));
					return files.includes(target) ? [target] : [];
				} catch {
					return [];
				}
			});
			assert.deepEqual(open, []);
		},
	);

	for (const refusal of refusals) {
		test.skipIf(refusal.posix === true && onWindows)(
			`refuses ${refusal.name} with invalid-setting, never naming a value`,
			async () => {
				const sandbox = createSnapshotSandbox();
				const error = await readSecretScanValues(refusal.make(sandbox.root)).then(
					() => undefined,
					(e: unknown) => toSnapshotError(e),
				);
				assert.ok(error, "expected a refusal");
				assert.equal(error.code, "invalid-setting");
				assert.equal(error.retryable, false);
				assert.match(error.message, refusal.why);
				assert.doesNotMatch(error.message, new RegExp(SECRET, "u"));
			},
		);
	}
});

describe("scanning the changed ranges of an image", () => {
	test("finds a value that crosses the edge between two reads of a long changed range", async () => {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "long.img");
		const size = 16 * 1024 * 1024;
		writeFileSync(image, Buffer.alloc(size, 0x20));
		const value = Buffer.from("SPLITVAL");
		// One read covers 8 MiB plus 7 bytes; the next starts 7 bytes before that end.
		writeBytes(image, 8 * 1024 * 1024 + 3, value);
		const error = await assertNoSecretsInChangedRanges({
			source: { path: image },
			ranges: [{ offset: 0, length: size }],
			size,
			values: [value],
		}).then(
			() => undefined,
			(e: unknown) => toSnapshotError(e),
		);
		assert.equal(error?.code, "secret-in-diff");
		assert.equal(error?.retryable, false);
		assert.equal(
			error?.message,
			"The save found listed secret value #1 (UTF-8) in changed data at byte 8388611 of the image, so nothing was " +
				"uploaded and the chain head is unchanged. Overwrite the value where it is, in the file that holds it: " +
				"deleting the file leaves its bytes in the image's free space, where the next save finds them again. Or " +
				"have the host trim the worktree's free space (for example `fstrim` on its mount). Then save again with " +
				"the same scan.",
		);
	});

	test("finds a value in a changed range listed after a later one", async () => {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "unsorted.img");
		writeFileSync(image, Buffer.alloc(4 * BLOCK, 0x20));
		writeBytes(image, BLOCK + 100, Buffer.from(SECRET));
		const error = await assertNoSecretsInChangedRanges({
			source: { path: image },
			ranges: [
				{ offset: 3 * BLOCK, length: BLOCK },
				{ offset: BLOCK, length: BLOCK },
			],
			size: 4 * BLOCK,
			values: [Buffer.from(SECRET)],
		}).then(
			() => undefined,
			(e: unknown) => toSnapshotError(e),
		);
		assert.equal(error?.code, "secret-in-diff");
		assert.match(error?.message ?? "", new RegExp(` at byte ${BLOCK + 100} `, "u"));
	});

	test("finds a value past the end of a changed range that lies inside another one", async () => {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "nested.img");
		writeFileSync(image, Buffer.alloc(4 * BLOCK, 0x20));
		writeBytes(image, 3 * BLOCK + 100, Buffer.from(SECRET));
		const error = await assertNoSecretsInChangedRanges({
			source: { path: image },
			ranges: [
				{ offset: 0, length: 4 * BLOCK },
				{ offset: 100, length: 10 },
			],
			size: 4 * BLOCK,
			values: [Buffer.from(SECRET)],
		}).then(
			() => undefined,
			(e: unknown) => toSnapshotError(e),
		);
		assert.equal(error?.code, "secret-in-diff");
		assert.match(error?.message ?? "", new RegExp(` at byte ${3 * BLOCK + 100} `, "u"));
	});

	test("passes without reading when no value is listed or no range changed", async () => {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "plain.img");
		writeFileSync(image, Buffer.alloc(BLOCK, 0x20));
		writeBytes(image, 100, Buffer.from(SECRET));
		await assertNoSecretsInChangedRanges({
			source: { path: image },
			ranges: [{ offset: 0, length: BLOCK }],
			size: BLOCK,
			values: [],
		});
		// An image that isn't there: with no changed range, there is nothing to open.
		await assertNoSecretsInChangedRanges({
			source: { path: join(sandbox.root, "absent.img") },
			ranges: [],
			size: BLOCK,
			values: [Buffer.from(SECRET)],
		});
	});

	test("reports a stop that comes as the scan finishes, even when the scan found nothing", async () => {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "plain.img");
		writeFileSync(image, Buffer.alloc(BLOCK, 0x20));
		const controller = new AbortController();
		const reason = new Error("stopped by the test");
		// The native scan sees no abort while it runs; the stop arrives just as its result does.
		const binding = loadNativeBlockdiff() as { secretScanFind: NativeBlockdiffBinding["secretScanFind"] };
		const scanFind = binding.secretScanFind;
		binding.secretScanFind = async (options) => {
			const found = await scanFind.call(binding, options);
			controller.abort(reason);
			return found;
		};
		try {
			const outcome = await assertNoSecretsInChangedRanges({
				source: { path: image },
				ranges: [{ offset: 0, length: BLOCK }],
				size: BLOCK,
				values: [Buffer.from(SECRET)],
				signal: controller.signal,
			}).then(
				() => "passed",
				(error: unknown) => error,
			);
			assert.equal(outcome, reason);
		} finally {
			binding.secretScanFind = scanFind;
		}
	});

	for (const [encoding, encode] of Object.entries(ENCODINGS)) {
		test(`finds a ${encoding} copy that crosses the edge between two reads, and names its encoding`, async () => {
			const sandbox = createSnapshotSandbox();
			const image = join(sandbox.root, "long.img");
			const size = 16 * 1024 * 1024;
			writeFileSync(image, Buffer.alloc(size, 0x20));
			// The second read starts at 8 MiB. This copy starts 4 bytes before it, and its UTF-16 forms end past
			// 8 MiB + 7, where a read overlap sized for the 8-byte UTF-8 value would end the first read.
			writeBytes(image, 8 * 1024 * 1024 - 4, encode("SPLITVAL"));
			const error = await assertNoSecretsInChangedRanges({
				source: { path: image },
				ranges: [{ offset: 0, length: size }],
				size,
				values: [Buffer.from("SPLITVAL")],
			}).then(
				() => undefined,
				(e: unknown) => toSnapshotError(e),
			);
			assert.equal(error?.code, "secret-in-diff");
			assert.match(error?.message ?? "", new RegExp(`value #1 \\(${encoding}\\) .* at byte 8388604 `, "u"));
		});
	}

	// The tildes put "+" into the standard base64 of the value's UTF-8 and UTF-16 bytes and "-" into the base64url, so a
	// copy in one alphabet is found only by that alphabet's forms; its hex has letters, so case matters too. Its
	// characters outside ASCII differ in their high bytes, so one byte order's UTF-16 never shows inside the other's.
	const ENCODED = "tok~~~€~~~Ж~~~漢~~~ʒ~~~en";
	// No zero byte after the value: one would complete the other byte order's UTF-16 form of an ASCII value too.
	const AFTER = Buffer.from([0xcd, 0xcd, 0xcd, 0xcd]);

	/** What the scan says about an image whose one changed block holds `planted`. */
	async function scanOf(planted: Buffer) {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "encoded.img");
		const size = 4 * BLOCK;
		writeFileSync(image, Buffer.alloc(size, 0x20));
		writeBytes(image, BLOCK + 100, planted);
		return assertNoSecretsInChangedRanges({
			source: { path: image },
			ranges: [{ offset: BLOCK, length: BLOCK }],
			size,
			values: [Buffer.from("unrelated-value"), Buffer.from(ENCODED)],
		}).then(
			() => undefined,
			(e: unknown) => toSnapshotError(e),
		);
	}

	for (const alphabet of ["base64", "base64url"] as const) {
		for (const [textName, encode] of [
			["", ENCODINGS["UTF-8"]],
			[" of UTF-16LE", ENCODINGS["UTF-16LE"]],
			[" of UTF-16BE", ENCODINGS["UTF-16BE"]],
		] as const) {
			for (const before of ["", "u", "us"]) {
				test(`finds a value as ${alphabet}${textName} when ${before.length} encoded bytes come before it in its group of three`, async () => {
					const text = Buffer.concat([Buffer.from(before), encode(ENCODED), AFTER]).toString(alphabet);
					const error = await scanOf(Buffer.from(text, "latin1"));
					assert.equal(error?.code, "secret-in-diff");
					assert.match(
						error?.message ?? "",
						new RegExp(`value #2 \\(${alphabet}${textName}\\) in changed data`, "u"),
					);
				});
			}
		}
	}

	// A base64 copy shares its first group of four characters with the bytes before the value when it starts inside a
	// group of three, and its last group with the bytes after it when it ends inside one. The scan matches only the groups
	// made of the value's bytes alone, so a change to a shared group alone must still count. Here those groups are the
	// longest form of the only value, so the read around the change must also reach past their whole length.
	for (const [side, before] of [
		["first", "us"],
		["last", ""],
	] as const) {
		test(`finds a base64 copy when only the ${side} group of characters, which it shares with other bytes, changed`, async () => {
			const utf16 = Buffer.from("tokenval", "utf16le");
			const ends = before.length + utf16.length;
			assert.notEqual(side === "first" ? before.length % 3 : ends % 3, 0, "that group must be shared");
			const text = Buffer.from(Buffer.concat([Buffer.from(before), utf16, AFTER]).toString("base64"), "latin1");
			const sandbox = createSnapshotSandbox();
			const image = join(sandbox.root, "shared-group.img");
			const size = 4 * BLOCK;
			writeFileSync(image, Buffer.alloc(size, 0x20));
			const at = BLOCK + 100;
			writeBytes(image, at, text);
			const group = side === "first" ? 0 : Math.floor((ends - 1) / 3);
			const error = await assertNoSecretsInChangedRanges({
				source: { path: image },
				ranges: [{ offset: at + 4 * group, length: 4 }],
				size,
				values: [Buffer.from("tokenval")],
			}).then(
				() => undefined,
				(e: unknown) => toSnapshotError(e),
			);
			assert.equal(error?.code, "secret-in-diff");
			assert.match(error?.message ?? "", /value #1 \(base64 of UTF-16LE\) in changed data/u);
		});
	}

	test("one scan of an image holding every form of a value finds each form in its own changed block", async () => {
		const value = Buffer.from(ENCODED);
		const planted: { readonly encoding: string; readonly bytes: Buffer }[] = [
			...Object.entries(ENCODINGS).map(([encoding, encode]) => ({ encoding, bytes: encode(ENCODED) })),
			{ encoding: "hex", bytes: Buffer.from(value.toString("hex"), "latin1") },
			{ encoding: "hex", bytes: Buffer.from(value.toString("hex").toUpperCase(), "latin1") },
			...(["base64", "base64url"] as const).flatMap((alphabet) =>
				Object.entries(ENCODINGS).flatMap(([textName, encode]) =>
					["", "u", "us"].map((before) => ({
						encoding: textName === "UTF-8" ? alphabet : `${alphabet} of ${textName}`,
						bytes: Buffer.from(
							Buffer.concat([Buffer.from(before), encode(ENCODED), AFTER]).toString(alphabet),
							"latin1",
						),
					})),
				),
			),
		];
		assert.equal(planted.length, 23);
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "every-form.img");
		const size = (planted.length + 2) * BLOCK;
		writeFileSync(image, Buffer.alloc(size, 0x20));
		for (const [k, { bytes }] of planted.entries()) writeBytes(image, (k + 1) * BLOCK + 100, bytes);
		const scan = (ranges: readonly { offset: number; length: number }[]) =>
			assertNoSecretsInChangedRanges({
				source: { path: image },
				ranges,
				size,
				values: [Buffer.from("unrelated-value"), value],
			}).then(
				() => undefined,
				(e: unknown) => toSnapshotError(e),
			);
		for (const [k, { encoding }] of planted.entries()) {
			const error = await scan([{ offset: (k + 1) * BLOCK, length: BLOCK }]);
			assert.equal(error?.code, "secret-in-diff", encoding);
			assert.match(error?.message ?? "", new RegExp(`value #2 \\(${encoding}\\) in changed data`, "u"));
		}
		// With every block changed, the copy that comes first in the image is the one named.
		const all = await scan([{ offset: 0, length: size }]);
		assert.match(all?.message ?? "", /value #2 \(UTF-8\) in changed data at byte \d+ /u);
		assert.match(all?.message ?? "", new RegExp(` at byte ${BLOCK + 100} `, "u"));
		// The blocks before and after the copies hold none.
		assert.equal(
			await scan([
				{ offset: 0, length: BLOCK },
				{ offset: size - BLOCK, length: BLOCK },
			]),
			undefined,
		);
	});

	for (const [caseName, toCase] of [
		["lower", (hex: string) => hex],
		["upper", (hex: string) => hex.toUpperCase()],
	] as const) {
		test(`finds a value as ${caseName}-case hex`, async () => {
			const error = await scanOf(Buffer.from(toCase(Buffer.from(ENCODED).toString("hex")), "latin1"));
			assert.equal(error?.code, "secret-in-diff");
			assert.match(error?.message ?? "", /value #2 \(hex\) in changed data/u);
		});
	}

	test("ignores a value that lies wholly in unchanged bytes next to a changed range", async () => {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "edge.img");
		writeFileSync(image, Buffer.alloc(4 * BLOCK, 0x20));
		writeBytes(image, BLOCK - 6, Buffer.from("NEARBY"));
		await assertNoSecretsInChangedRanges({
			source: { path: image },
			ranges: [{ offset: BLOCK, length: BLOCK }],
			size: 4 * BLOCK,
			values: [Buffer.from("NEARBY"), Buffer.from("a-much-longer-value-widens")],
		});
	});

	test.skipIf(process.platform === "win32")(
		"stops a long scan when its signal aborts, rejecting with the signal's reason",
		async () => {
			const sandbox = createSnapshotSandbox();
			const image = join(sandbox.root, "huge.img");
			// A sparse terabyte: reading all of it takes minutes, so only the signal can end this scan in time.
			const size = 1024 ** 4;
			writeFileSync(image, "");
			truncateSync(image, size);
			const controller = new AbortController();
			const reason = new Error("stopped by the test");
			setTimeout(() => controller.abort(reason), 100).unref();
			const started = performance.now();
			const outcome = await assertNoSecretsInChangedRanges({
				source: { path: image },
				ranges: [{ offset: 0, length: size }],
				size,
				values: [Buffer.from("anything")],
				signal: controller.signal,
			}).then(
				() => "finished",
				(error: unknown) => error,
			);
			assert.equal(outcome, reason);
			assert.ok(performance.now() - started < 10_000, "the scan went on after the signal aborted");
		},
	);

	test.skipIf(process.platform === "win32")(
		"stops a long scan even when a handler on the caller's signal stops the abort event",
		async () => {
			const sandbox = createSnapshotSandbox();
			const image = join(sandbox.root, "huge.img");
			const size = 1024 ** 4;
			writeFileSync(image, "");
			truncateSync(image, size);
			const controller = new AbortController();
			controller.signal.onabort = (event) => event.stopImmediatePropagation();
			const reason = new Error("stopped by the test");
			setTimeout(() => controller.abort(reason), 100).unref();
			const started = performance.now();
			const outcome = await assertNoSecretsInChangedRanges({
				source: { path: image },
				ranges: [{ offset: 0, length: size }],
				size,
				values: [Buffer.from("anything")],
				signal: controller.signal,
			}).then(
				() => "finished",
				(error: unknown) => error,
			);
			assert.equal(outcome, reason);
			assert.ok(performance.now() - started < 10_000, "the scan went on after the signal aborted");
		},
	);

	test("leaves a handler the caller set on its signal in place", async () => {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "small.img");
		writeFileSync(image, Buffer.alloc(BLOCK, 0x20));
		const controller = new AbortController();
		let calls = 0;
		controller.signal.onabort = () => {
			calls += 1;
		};
		await assertNoSecretsInChangedRanges({
			source: { path: image },
			ranges: [{ offset: 0, length: BLOCK }],
			size: BLOCK,
			values: [Buffer.from("anything")],
			signal: controller.signal,
		});
		controller.abort();
		assert.equal(calls, 1);
	});

	test("refuses when the image can't be read in full, rather than passing", async () => {
		const sandbox = createSnapshotSandbox();
		const image = join(sandbox.root, "short.img");
		writeFileSync(image, Buffer.alloc(BLOCK, 0x20));
		const error = await assertNoSecretsInChangedRanges({
			source: { path: image },
			ranges: [{ offset: 0, length: 2 * BLOCK }],
			size: 2 * BLOCK,
			values: [Buffer.from("anything")],
		}).then(
			() => undefined,
			(e: unknown) => toSnapshotError(e),
		);
		assert.equal(error?.code, "io");
		assert.equal(error?.retryable, false);
		assert.match(
			error?.message ?? "",
			/^The secret scan couldn't read the image \(.+\), so nothing was uploaded and the chain head is unchanged\.$/u,
		);
	});
});

describe("saving with a secret scan", () => {
	test("refuses with secret-in-diff when a changed block holds a listed value, uploading nothing", async () => {
		const env = await savedChain();
		const storeBefore = filesUnder(env.sandbox.storeDir);
		writeBytes(env.imageA, BLOCK * 6 + 100, Buffer.from(`token=${SECRET}\n`));
		const callsBefore = env.mock.calls.length;

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			scanSecretsFile: writeSecretsFile(env.sandbox.root, ["unrelated-value", SECRET]),
			...env.common,
		});

		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "secret-in-diff");
		assert.match(report.error.message, /value #2 .*nothing was uploaded/u);
		assert.doesNotMatch(report.error.message, new RegExp(SECRET, "u"));
		// The fix a deleted file needs too, and never a save that skips the scan.
		assert.match(
			report.error.message,
			/Overwrite the value where it is.*free space.*save again with the same scan\.$/su,
		);
		assert.deepEqual(env.mock.calls.slice(callsBefore), ["checkpoint", "release"]);
		assert.deepEqual(filesUnder(env.sandbox.storeDir), storeBefore);
		assert.equal(await headGeneration(env), 1);
	});

	for (const encoding of ["UTF-16LE", "UTF-16BE"] as const) {
		test(`refuses with secret-in-diff when a changed block holds only a ${encoding} copy, uploading nothing`, async () => {
			const env = await savedChain();
			const storeBefore = filesUnder(env.sandbox.storeDir);
			// No zero byte next to the copy: one would complete the other byte order's form of an ASCII value too.
			writeImageBlock(env.imageA, BLOCK * 6, 0xcd);
			writeBytes(env.imageA, BLOCK * 6 + 100, ENCODINGS[encoding](SECRET));
			const callsBefore = env.mock.calls.length;

			const report = await saveSnapshotInternal({
				cwd: env.mountA,
				chain: CHAIN,
				scanSecretsFile: writeSecretsFile(env.sandbox.root, [SECRET]),
				...env.common,
			});

			assert.equal(report.saved, false);
			if (report.saved) throw new Error("unreachable");
			assert.equal(report.error.code, "secret-in-diff");
			assert.match(report.error.message, new RegExp(`value #1 \\(${encoding}\\) .*nothing was uploaded`, "u"));
			assert.doesNotMatch(report.error.message, new RegExp(SECRET, "u"));
			assert.deepEqual(env.mock.calls.slice(callsBefore), ["checkpoint", "release"]);
			assert.deepEqual(filesUnder(env.sandbox.storeDir), storeBefore);
			assert.equal(await headGeneration(env), 1);
		});
	}

	test("numbers a found value by its position in the secrets file, duplicates included", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 6, 0xcd);
		writeBytes(env.imageA, BLOCK * 6 + 100, ENCODINGS["UTF-16BE"](SECRET));

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			scanSecretsFile: writeSecretsFile(env.sandbox.root, ["unrelated-value", "unrelated-value", SECRET]),
			...env.common,
		});

		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "secret-in-diff");
		assert.match(report.error.message, /value #3 \(UTF-16BE\) /u);
	});

	test("refuses a value that starts in unchanged base bytes and ends in a changed block", async () => {
		const env = await savedChain();
		// The base's first block is filled with 0x11, so its last four bytes are unchanged base data.
		writeBytes(env.imageA, BLOCK, Buffer.from("TAIL-of-the-secret"));
		const straddling = `\u0011\u0011\u0011\u0011TAIL-of`;

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			scanSecretsFile: writeSecretsFile(env.sandbox.root, [straddling]),
			...env.common,
		});

		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "secret-in-diff");
		assert.match(report.error.message, /at byte 4092 /u);
		assert.equal(await headGeneration(env), 1);
	});

	test("refuses a save that would also upload a new base, which the scan can't read, uploading nothing", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-guards-");
		const mock = createMockMount();
		const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
		const baseImage = join(sandbox.root, "base.img");
		writeFileSync(baseImage, Buffer.alloc(4 * BLOCK, 0x20));
		writeBytes(baseImage, BLOCK, Buffer.from(SECRET));
		const image = join(sandbox.root, "worktree.img");
		writeFileSync(image, Buffer.alloc(4 * BLOCK, 0x20));
		const storeBefore = filesUnder(sandbox.storeDir);

		const report = await saveSnapshotInternal({
			cwd: sandbox.mount("a"),
			chain: CHAIN,
			imagePath: image,
			baseImagePath: baseImage,
			scanSecretsFile: writeSecretsFile(sandbox.root, [SECRET]),
			...common,
		});

		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "invalid-setting");
		assert.match(report.error.message, /can't also upload a new base/u);
		assert.deepEqual(filesUnder(sandbox.storeDir), storeBefore);
	});

	test("saves when no listed value is in the changed data", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			scanSecretsFile: writeSecretsFile(env.sandbox.root, [SECRET]),
			...env.common,
		});

		assert.equal(report.saved, true);
		assert.equal(await headGeneration(env), 2);
	});

	test("refuses before checkpointing when the secrets file can't be used", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);
		const callsBefore = env.mock.calls.length;

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			scanSecretsFile: writeSecretsFile(env.sandbox.root, []),
			...env.common,
		});

		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "invalid-setting");
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
	});
});

describe("the checkpoint-captured event", () => {
	test("is reported once, with the new generation and the helper's attestation, before the manifest is written", async () => {
		const env = await savedChain({ attestation: ({ generation }) => ({ signedFor: generation }) });
		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);
		const order: string[] = [];
		const events: SnapshotSaveEvent[] = [];

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onEvent: (event) => {
				events.push(event);
				order.push("event");
			},
			onBeforeManifestPut: () => {
				order.push("manifest");
			},
			...env.common,
		});

		assert.equal(report.saved, true);
		assert.deepEqual(events, [{ type: "checkpoint-captured", generation: 2, attestation: { signedFor: 2 } }]);
		assert.deepEqual(order, ["event", "manifest"]);
	});
});

describe("the head a host save expects", () => {
	test("--head-must-be refuses another head before the checkpoint, and the head stays", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);
		const callsBefore = env.mock.calls.length;

		const report = await saveSnapshotInternal({ cwd: env.mountA, chain: CHAIN, headMustBe: 2, ...env.common });

		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "chain-conflict");
		assert.equal(report.error.headGeneration, 1);
		assert.equal(report.error.expectedGeneration, 2);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
		assert.equal(await headGeneration(env), 1);
	});

	test("--head-must-be with the stored head publishes exactly the next generation", async () => {
		const env = await savedChain({ attestation: ({ generation }) => ({ signedFor: generation }) });
		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);

		const report = await saveSnapshotInternal({ cwd: env.mountA, chain: CHAIN, headMustBe: 1, ...env.common });

		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		if (!report.saved) throw new Error("unreachable");
		assert.equal(report.generation, 2);
		assert.deepEqual(report.attestation, { signedFor: 2 });
	});

	test("a save whose head moves after its checkpoint publishes nothing, not a later generation", async () => {
		const env = await savedChain({ attestation: ({ generation }) => ({ signedFor: generation }) });
		const mountB = env.sandbox.mount("b");
		const restored = await restoreSnapshotInternal({ cwd: mountB, chain: CHAIN, ...env.common });
		assert.equal(restored.status, "restored");
		if (restored.status !== "restored") throw new Error("unreachable");
		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);
		let competing: Awaited<ReturnType<typeof saveSnapshot>> | undefined;

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			headMustBe: 1,
			onBeforeManifestPut: async () => {
				writeImageBlock(restored.imagePath, BLOCK * 8, 0xee);
				competing = await saveSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
			},
			...env.common,
		});

		assert.equal(competing?.saved, true);
		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "chain-conflict");
		const listed = await listSnapshotGenerations({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(listed.head?.generation, 2);
		assert.equal(listed.head?.snapshotId, competing?.saved ? competing.snapshotId : undefined);
	});
});

describe("stopping a save", () => {
	test("an abort after the checkpoint releases it, reports aborted, and leaves the head alone", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);
		const stop = new AbortController();
		const callsBefore = env.mock.calls.length;

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			signal: stop.signal,
			onEvent: () => stop.abort(),
			...env.common,
		});

		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "aborted");
		assert.deepEqual(env.mock.calls.slice(callsBefore), ["checkpoint", "release"]);
		assert.equal(await headGeneration(env), 1);
	});
});

describe("saving through a mount helper", () => {
	test("never reads the --image file or writes scratch files beside it", async () => {
		const env = await savedChain({}, { mountHelper: "/run/no-such-helper.sock" });
		// The helper's checkpoint reads its own copy, so the image file the host names may be gone.
		const liveCopy = join(env.sandbox.root, "helper-live.img");
		const { copyFileSync, mkdirSync } = await import("node:fs");
		copyFileSync(env.imageA, liveCopy);
		writeImageBlock(liveCopy, BLOCK * 7, 0xcd);
		const checkpoint = env.mock.controller.checkpoint!;
		env.mock.controller.checkpoint = (ctx) => checkpoint({ ...ctx, imagePath: liveCopy });
		const helperImages = join(env.sandbox.root, "helper-images");
		mkdirSync(helperImages);
		const namedImage = join(helperImages, "wt1.img");

		const report = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			imagePath: namedImage,
			...env.common,
		});

		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		assert.equal(await headGeneration(env), 2);
		assert.deepEqual(readdirSync(helperImages), []);
	});
});

describe("atomic snapshots save from a host", () => {
	async function hostRun(stopOnEvent: boolean) {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 7, 0xcd);
		const signals = new EventEmitter();
		const lines: string[] = [];
		const code = await runSnapshotsCommand(
			[
				"host",
				"save",
				"--worktree",
				env.mountA,
				"--image",
				env.imageA,
				"--storage",
				env.sandbox.storeUrl,
				"--json-events",
			],
			{
				cwd: env.sandbox.root,
				agentDir: env.sandbox.agentDir,
				env: {
					ATOMIC_SNAPSHOTS: "1",
					ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
					ATOMIC_SNAPSHOTS_CHAIN: CHAIN,
					ATOMIC_SNAPSHOTS_IMAGE_DIR: env.sandbox.imageDir,
					ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: env.sandbox.baseCacheDir,
				},
				signals,
				stdout: (line) => {
					lines.push(line);
					if (stopOnEvent && line.includes("checkpoint-captured")) signals.emit("SIGTERM", "SIGTERM");
				},
				stderr: (line) => lines.push(`stderr: ${line}`),
			},
		);
		return { env, code, lines, signals };
	}

	test("--json-events prints one event line, then one result line", async () => {
		const { code, lines, signals } = await hostRun(false);

		assert.equal(code, 0, lines.join("\n"));
		assert.equal(lines.length, 2, lines.join("\n"));
		const event = JSON.parse(lines[0]!) as Record<string, unknown>;
		const result = JSON.parse(lines[1]!) as Record<string, unknown>;
		assert.deepEqual(event, { type: "event", event: "checkpoint-captured", generation: 2 });
		assert.equal(result.type, "result");
		assert.equal(result.saved, true);
		assert.equal(result.generation, 2);
		assert.equal(signals.listenerCount("SIGTERM"), 0);
		assert.equal(signals.listenerCount("SIGINT"), 0);
	});

	test("SIGTERM during the save reports aborted, exits 143, and leaves the head where it was", async () => {
		const { env, code, lines } = await hostRun(true);

		assert.equal(code, 143, lines.join("\n"));
		const result = JSON.parse(lines.at(-1)!) as { type: string; saved: boolean; error: { code: string } };
		assert.equal(result.type, "result");
		assert.equal(result.saved, false);
		assert.equal(result.error.code, "aborted");
		assert.equal(await headGeneration(env), 1);
	});
});
