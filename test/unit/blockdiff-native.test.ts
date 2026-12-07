import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	blockdiffApply,
	blockdiffBlockHashes,
	blockdiffCreate,
	blockdiffMeasure,
	blockdiffProbe,
	blockdiffView,
} from "@bastani/atomic-natives";
import { afterEach, describe, test } from "vitest";
import { spawnSyncCollect } from "../helpers/runtime.js";

const createdDirs: string[] = [];

function makeTempDir(prefix: string, baseDir = tmpdir()): string {
	const dir = mkdtempSync(join(baseDir, prefix));
	createdDirs.push(dir);
	return dir;
}

function sha256(data: Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

function writeU64LE(buf: Buffer, offset: number, value: bigint): void {
	buf.writeBigUInt64LE(value, offset);
}

function hasErrorCode(code: string): (err: unknown) => boolean {
	return (err: unknown) => err instanceof Error && (err as { code?: unknown }).code === code;
}

afterEach(() => {
	while (createdDirs.length > 0) {
		const dir = createdDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("blockdiff native bindings", () => {
	test("probes capabilities of a directory and enforces platform engine policy", async () => {
		const dir = makeTempDir("atomic-blockdiff-probe-");
		const cap = await blockdiffProbe(dir);
		assert.equal(cap.blockSize, 4096);
		assert.ok(cap.clusterSize >= 512);
		assert.ok(["metadata-only", "content"].includes(cap.recommendedEngine));
		assert.equal(typeof cap.platform, "string");
		assert.equal(typeof cap.fsType, "string");

		// Windows diffs by content; macOS reads block addresses only on APFS.
		if (process.platform === "win32" || (process.platform === "darwin" && cap.fsType !== "apfs")) {
			assert.equal(cap.recommendedEngine, "content");
			assert.equal(cap.blockMap, false);
		}
	});

	test.skipIf(process.platform === "win32")(
		"measure refuses a target that isn't a regular file at once, without waiting for a writer",
		{ timeout: 20_000 },
		async () => {
			const dir = makeTempDir("atomic-blockdiff-measure-fifo-");
			const base = join(dir, "base.img");
			writeFileSync(base, Buffer.alloc(8192, 0x5a));
			const fifo = join(dir, "target.fifo");
			assert.equal(spawnSyncCollect(["mkfifo", fifo]).exitCode, 0);
			await assert.rejects(blockdiffMeasure({ targetFile: fifo, baseFile: base }), hasErrorCode("INVALID_INPUT"));
		},
	);

	test("round-trips empty, unaligned, read-only, grown, shrunk, verified, and block-hashed files", async () => {
		const dir = makeTempDir("atomic-blockdiff-rt-");

		// 1. Empty target (0 bytes) overwrites a pre-existing longer file cleanly
		const emptyTarget = join(dir, "empty.bin");
		const emptyBdiff = join(dir, "empty.bdiff");
		const emptyOut = join(dir, "empty.out");
		writeFileSync(emptyTarget, Buffer.alloc(0));
		const emptyCreated = await blockdiffCreate({
			bdiffOutput: emptyBdiff,
			targetFile: emptyTarget,
			engine: "content",
		});
		assert.equal(emptyCreated.targetSize, 0);
		assert.equal(emptyCreated.rangeCount, 0);
		assert.equal(emptyCreated.bdiffFileBytes, 4096);
		writeFileSync(emptyOut, Buffer.alloc(8192, 0x78));
		await blockdiffApply({ bdiffInput: emptyBdiff, targetFile: emptyOut });
		assert.equal(readFileSync(emptyOut).byteLength, 0);

		// 2. Unaligned target (read-only source) against unaligned base + block-hash diffing + verify
		const base = join(dir, "base.bin");
		const target = join(dir, "target.bin");
		const bdiff = join(dir, "delta.bdiff");
		const bdiffFromHashes = join(dir, "delta-hashed.bdiff");
		const restored = join(dir, "restored.bin");

		const baseBytes = Buffer.alloc(10_000, 0x41);
		baseBytes.fill(0x42, 4096, 8192);
		writeFileSync(base, baseBytes);

		const targetBytes = Buffer.concat([baseBytes, Buffer.from("extra-unaligned-tail")]);
		targetBytes[5000] = 0x5a;
		writeFileSync(target, targetBytes);
		// Read-only source file must work cleanly on every OS (including Windows without FlushFileBuffers failure)
		chmodSync(target, 0o444);

		try {
			const created = await blockdiffCreate({
				bdiffOutput: bdiff,
				targetFile: target,
				baseFile: base,
				engine: "auto",
				verify: true,
			});
			if (process.platform === "darwin" || process.platform === "win32") {
				assert.equal(created.engine, "content");
			}
			assert.equal(created.targetSize, targetBytes.byteLength);
			assert.equal(created.baseSize, baseBytes.byteLength);
			assert.equal(created.bdiffSha256, sha256(readFileSync(bdiff)));

			const hashes = await blockdiffBlockHashes(base);
			assert.equal(hashes.fileSize, baseBytes.byteLength);
			assert.equal(hashes.blockSize, 4096);
			assert.equal(hashes.blockCount, 3);
			assert.equal(hashes.fileSha256, sha256(baseBytes));
			assert.equal(hashes.blockHashes.byteLength, 3 * 32);

			const hashedCreated = await blockdiffCreate({
				bdiffOutput: bdiffFromHashes,
				targetFile: target,
				engine: "content",
				baseBlockHashes: hashes.blockHashes,
				baseSize: hashes.fileSize,
			});
			assert.equal(hashedCreated.rangeCount, created.rangeCount);
			assert.deepEqual(readFileSync(bdiff), readFileSync(bdiffFromHashes));

			// Pre-populate restored with longer stale data
			writeFileSync(restored, Buffer.alloc(24_576, 0x58));
			const applied = await blockdiffApply({
				bdiffInput: bdiff,
				targetFile: restored,
				baseFile: base,
				expectedBaseSha256: hashes.fileSha256,
				verify: true,
			});
			assert.equal(applied.targetSize, targetBytes.byteLength);
			assert.equal(applied.targetSha256, sha256(targetBytes));
			assert.deepEqual(readFileSync(restored), targetBytes);

			// 3. View supports both formatted text and omitted formatted output for JSON callers
			const viewText = await blockdiffView(bdiff, "0x1000", true);
			assert.equal(viewText.kind, "bdiff");
			assert.equal(viewText.targetSize, targetBytes.byteLength);
			assert.equal(viewText.baseSize, baseBytes.byteLength);
			assert.ok(viewText.formatted?.includes("BDiff File:"));
			assert.ok(viewText.formatted?.includes(">0:"));

			const viewRaw = await blockdiffView(bdiff, undefined, false);
			assert.equal(viewRaw.kind, "bdiff");
			assert.equal(viewRaw.formatted, undefined);

			// 4. Shrinking target against larger base
			const shrunk = join(dir, "shrunk.bin");
			const shrunkBdiff = join(dir, "shrunk.bdiff");
			const shrunkOut = join(dir, "shrunk.out");
			const shrunkBytes = baseBytes.subarray(0, 300);
			writeFileSync(shrunk, shrunkBytes);
			await blockdiffCreate({ bdiffOutput: shrunkBdiff, targetFile: shrunk, baseFile: base, engine: "content" });
			await blockdiffApply({ bdiffInput: shrunkBdiff, targetFile: shrunkOut, baseFile: base });
			assert.deepEqual(readFileSync(shrunkOut), shrunkBytes);
		} finally {
			chmodSync(target, 0o644);
		}
	});

	test("preserves existing file mode on Unix and inherits source mode for new outputs", async () => {
		if (process.platform === "win32") return;
		const dir = makeTempDir("atomic-blockdiff-modes-");
		const base = join(dir, "base.bin");
		const target = join(dir, "target.bin");
		const bdiff = join(dir, "diff.bdiff");
		const newOut = join(dir, "new.bin");
		const existingOut = join(dir, "existing.bin");

		writeFileSync(base, Buffer.alloc(4096, 0x41));
		chmodSync(base, 0o750);
		writeFileSync(target, Buffer.alloc(4096, 0x42));
		chmodSync(target, 0o640);

		await blockdiffCreate({ bdiffOutput: bdiff, targetFile: target, baseFile: base, engine: "content" });
		assert.equal(statSync(bdiff).mode & 0o777, 0o640);

		await blockdiffApply({ bdiffInput: bdiff, targetFile: newOut, baseFile: base });
		assert.equal(statSync(newOut).mode & 0o777, 0o750);

		writeFileSync(existingOut, Buffer.from("old"));
		chmodSync(existingOut, 0o600);
		await blockdiffApply({ bdiffInput: bdiff, targetFile: existingOut, baseFile: base });
		assert.equal(statSync(existingOut).mode & 0o777, 0o600);
	});

	test("rejects corrupt, hostile, and wrong-base inputs with typed error.code without modifying target", async () => {
		const dir = makeTempDir("atomic-blockdiff-corrupt-");
		const base = join(dir, "base.bin");
		const target = join(dir, "target.bin");
		const sentinel = Buffer.from("untouched-existing-target-data");
		writeFileSync(base, Buffer.alloc(8192, 0x41));
		writeFileSync(target, sentinel);

		const hostileCases: Array<{ name: string; bytes: Buffer }> = [
			{
				name: "bad-magic",
				bytes: (() => {
					const b = Buffer.alloc(4096);
					b.write("NOTBDIFF", 0, "ascii");
					return b;
				})(),
			},
			{
				name: "huge-count",
				bytes: (() => {
					const b = Buffer.alloc(4096);
					b.write("BDIFFv1\0", 0, "ascii");
					writeU64LE(b, 8, 4096n);
					writeU64LE(b, 24, 0xffffffffffffffffn);
					return b;
				})(),
			},
			{
				name: "range-past-target-size",
				bytes: (() => {
					const b = Buffer.alloc(8192);
					b.write("BDIFFv1\0", 0, "ascii");
					writeU64LE(b, 8, 4096n);
					writeU64LE(b, 16, 4096n);
					writeU64LE(b, 24, 1n);
					writeU64LE(b, 32, 1048576n);
					writeU64LE(b, 40, 4096n);
					return b;
				})(),
			},
			{
				name: "overlapping-ranges",
				bytes: (() => {
					const b = Buffer.alloc(4096 + 8192);
					b.write("BDIFFv1\0", 0, "ascii");
					writeU64LE(b, 8, 16384n);
					writeU64LE(b, 16, 8192n);
					writeU64LE(b, 24, 2n);
					writeU64LE(b, 32, 4096n);
					writeU64LE(b, 40, 4096n);
					writeU64LE(b, 48, 4096n);
					writeU64LE(b, 56, 4096n);
					return b;
				})(),
			},
			{
				name: "truncated-data",
				bytes: (() => {
					const b = Buffer.alloc(4096 + 4095);
					b.write("BDIFFv1\0", 0, "ascii");
					writeU64LE(b, 8, 8192n);
					writeU64LE(b, 16, 8192n);
					writeU64LE(b, 24, 1n);
					writeU64LE(b, 32, 0n);
					writeU64LE(b, 40, 4096n);
					return b;
				})(),
			},
		];

		for (const { name, bytes } of hostileCases) {
			const badFile = join(dir, `${name}.bdiff`);
			writeFileSync(badFile, bytes);
			await assert.rejects(
				() => blockdiffApply({ bdiffInput: badFile, targetFile: target, baseFile: base }),
				hasErrorCode("CORRUPT"),
				`${name} apply must reject with error.code === "CORRUPT"`,
			);
			await assert.rejects(
				() => blockdiffView(badFile),
				hasErrorCode("CORRUPT"),
				`${name} view must reject with error.code === "CORRUPT"`,
			);
			assert.deepEqual(readFileSync(target), sentinel, `${name} must not modify target`);
		}

		// Valid .bdiff with wrong base size, missing base, and wrong base hash
		const validTarget = join(dir, "valid-target.bin");
		const validBdiff = join(dir, "valid.bdiff");
		const wrongSizeBase = join(dir, "wrong-size-base.bin");
		const wrongHashBase = join(dir, "wrong-hash-base.bin");
		writeFileSync(validTarget, Buffer.alloc(8192, 0x42));
		writeFileSync(wrongSizeBase, Buffer.alloc(4096, 0x41));
		writeFileSync(wrongHashBase, Buffer.alloc(8192, 0x57));
		await blockdiffCreate({ bdiffOutput: validBdiff, targetFile: validTarget, baseFile: base, engine: "content" });

		await assert.rejects(
			() => blockdiffApply({ bdiffInput: validBdiff, targetFile: target, baseFile: wrongSizeBase }),
			hasErrorCode("BASE_SIZE_MISMATCH"),
		);
		await assert.rejects(
			() => blockdiffApply({ bdiffInput: validBdiff, targetFile: target }),
			hasErrorCode("BASE_SIZE_MISMATCH"),
		);
		await assert.rejects(
			() =>
				blockdiffApply({
					bdiffInput: validBdiff,
					targetFile: target,
					baseFile: wrongHashBase,
					expectedBaseSha256: sha256(readFileSync(base)),
				}),
			hasErrorCode("BASE_HASH_MISMATCH"),
		);
		assert.deepEqual(readFileSync(target), sentinel);

		// An explicit metadata-only request works on macOS APFS and is refused with UNSUPPORTED on Windows and other
		// macOS file systems.
		const apfs = process.platform === "darwin" && (await blockdiffProbe(dir)).fsType === "apfs";
		if (apfs) {
			const created = await blockdiffCreate({
				bdiffOutput: join(dir, "metadata.bdiff"),
				targetFile: validTarget,
				baseFile: base,
				engine: "metadata-only",
			});
			assert.equal(created.engine, "metadata-only");
		} else if (process.platform === "darwin" || process.platform === "win32") {
			await assert.rejects(
				() =>
					blockdiffCreate({
						bdiffOutput: join(dir, "refused-meta.bdiff"),
						targetFile: validTarget,
						baseFile: base,
						engine: "metadata-only",
					}),
				hasErrorCode("UNSUPPORTED"),
			);
		}
		await assert.rejects(
			() =>
				blockdiffCreate({
					bdiffOutput: join(dir, "refused-clone.bdiff"),
					targetFile: validTarget,
					baseFile: base,
					engine: "clone-base",
				}),
			hasErrorCode("UNSUPPORTED"),
		);
	});

	test.skipIf(process.platform === "win32")(
		"apply refuses an output folder other accounts can change unless it is sticky, and writes nothing there",
		async () => {
			const dir = makeTempDir("atomic-blockdiff-folders-");
			const targetBytes = Buffer.alloc(8192, 0x39);
			writeFileSync(join(dir, "base.img"), Buffer.alloc(8192, 0x31));
			writeFileSync(join(dir, "target.img"), targetBytes);
			const bdiff = join(dir, "snap.bdiff");
			await blockdiffCreate({
				bdiffOutput: bdiff,
				targetFile: join(dir, "target.img"),
				baseFile: join(dir, "base.img"),
				engine: "content",
			});
			const folder = (name: string, mode: number) => {
				const path = join(dir, name);
				mkdirSync(path);
				chmodSync(path, mode);
				return path;
			};
			const shared = folder("shared", 0o777);
			const sticky = folder("sticky", 0o1777);
			const own = folder("own", 0o755);

			const refusal = await blockdiffApply({
				bdiffInput: bdiff,
				targetFile: join(shared, "out.img"),
				baseFile: join(dir, "base.img"),
			}).then(
				() => assert.fail("expected a refusal"),
				(error: unknown) => error as Error & { code?: unknown },
			);
			const real = realpathSync(shared);
			assert.equal(refusal.code, "UNSAFE_OUTPUT_FOLDER");
			assert.ok(refusal.message.startsWith("Atomic won't write '"), refusal.message);
			assert.ok(
				refusal.message.includes(
					`the folder '${real}' can be changed by other accounts (mode 0777) and isn't sticky`,
				),
				refusal.message,
			);
			assert.ok(
				refusal.message.includes(`Fix it with: chmod o-w ${real} (or chmod +t ${real} to keep it shared)`),
				refusal.message,
			);
			assert.deepEqual(readdirSync(shared), []);

			for (const ok of [sticky, own]) {
				await blockdiffApply({
					bdiffInput: bdiff,
					targetFile: join(ok, "out.img"),
					baseFile: join(dir, "base.img"),
				});
				assert.deepEqual(readFileSync(join(ok, "out.img")), targetBytes);
				assert.deepEqual(readdirSync(ok), ["out.img"]);
			}
		},
	);

	test("survives abrupt process termination during create and apply without partial outputs or leaked temps", async () => {
		const dir = makeTempDir("atomic-blockdiff-crash-");
		const realDir = realpathSync(dir);
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		const completeBdiff = join(dir, "complete.bdiff");

		// Large payload + verify:true keeps the native Rust worker inside write + fsync + SHA-256
		// verification long enough to reliably observe its temp file/fd and kill mid-operation.
		const size = (process.platform === "linux" ? 128 : 64) * 1024 * 1024;
		const baseBuf = Buffer.alloc(size, 0x21);
		const targetBuf = Buffer.alloc(size, 0x73);
		writeFileSync(base, baseBuf);
		writeFileSync(target, targetBuf);
		await blockdiffCreate({ bdiffOutput: completeBdiff, targetFile: target, baseFile: base, engine: "content" });
		const bindingPath = createRequire(import.meta.url).resolve("@bastani/atomic-natives");

		const tempInFlight = (pid: number, tag: "create" | "apply"): boolean => {
			const namedPrefix = `.blockdiff-${tag}-${pid}-`;
			try {
				// A named temporary file, or (on Linux and macOS) the private folder it is made in until it is published.
				if (readdirSync(dir).some((entry) => entry.startsWith(namedPrefix) && /\.(tmp|dir)$/u.test(entry))) {
					return true;
				}
			} catch {
				// directory entry race while polling
			}
			if (process.platform === "linux") {
				try {
					for (const fd of readdirSync(`/proc/${pid}/fd`)) {
						try {
							const link = readlinkSync(`/proc/${pid}/fd/${fd}`);
							if (
								(link.startsWith(`${realDir}/`) || link.startsWith(`${dir}/`)) &&
								(link.includes("(deleted)") || link.includes(namedPrefix))
							) {
								return true;
							}
						} catch {
							// fd closed between readdir and readlink
						}
					}
				} catch {
					// process exited
				}
			}
			return false;
		};

		const killMidWrite = (
			tag: "create" | "apply",
			script: string,
		): Promise<{
			sawStarted: boolean;
			sawTempInFlight: boolean;
			sawDone: boolean;
			killedBySignal: boolean;
			exitCode: number | null;
		}> =>
			new Promise((resolvePromise, rejectPromise) => {
				const child = spawn(process.execPath, ["-e", script], {
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});
				let stdout = "";
				let sawStarted = false;
				let sawTempInFlight = false;
				let sawDone = false;
				let killSent = false;
				let pollTimer: NodeJS.Timeout | undefined;
				const hardDeadline = setTimeout(() => {
					if (pollTimer) clearInterval(pollTimer);
					try {
						child.kill("SIGKILL");
					} catch {}
				}, 15_000);

				const startPolling = () => {
					if (pollTimer || child.pid === undefined) return;
					const pid = child.pid;
					pollTimer = setInterval(() => {
						if (killSent) return;
						if (tempInFlight(pid, tag)) {
							sawTempInFlight = true;
							killSent = true;
							if (pollTimer) clearInterval(pollTimer);
							try {
								child.kill("SIGKILL");
							} catch {}
						}
					}, 1);
				};

				child.stdout.on("data", (chunk: Buffer) => {
					stdout += chunk.toString("utf8");
					if (!sawStarted && stdout.includes("STARTED\n")) {
						sawStarted = true;
						startPolling();
					}
					if (stdout.includes("DONE\n")) {
						sawDone = true;
					}
				});
				child.once("error", (err) => {
					if (pollTimer) clearInterval(pollTimer);
					clearTimeout(hardDeadline);
					rejectPromise(err);
				});
				child.once("exit", (code, signal) => {
					if (pollTimer) clearInterval(pollTimer);
					clearTimeout(hardDeadline);
					const killedBySignal = signal === "SIGKILL" || (process.platform === "win32" && killSent && !sawDone);
					resolvePromise({ sawStarted, sawTempInFlight, sawDone, killedBySignal, exitCode: code });
				});
			});

		const runUntilCaughtMidWrite = async (
			label: string,
			tag: "create" | "apply",
			outPath: string,
			sentinel: Buffer | null,
			script: string,
		): Promise<void> => {
			let caught = false;
			for (let attempt = 0; attempt < 8; attempt++) {
				if (sentinel !== null) {
					writeFileSync(outPath, sentinel);
				} else {
					rmSync(outPath, { force: true });
				}
				const res = await killMidWrite(tag, script);
				assert.equal(res.sawStarted, true, `${label}: child must start native operation before kill`);
				if (res.sawTempInFlight && !res.sawDone && res.killedBySignal) {
					if (sentinel === null && !existsSync(outPath)) {
						caught = true;
						break;
					}
					if (sentinel !== null && existsSync(outPath) && readFileSync(outPath).equals(sentinel)) {
						caught = true;
						break;
					}
				}
			}
			assert.equal(
				caught,
				true,
				`${label}: must observe in-flight temp output and land SIGKILL mid-write before publish`,
			);
			if (sentinel === null) {
				assert.equal(existsSync(outPath), false, `${label}: killed mid-write must leave new destination absent`);
			} else {
				assert.ok(
					readFileSync(outPath).equals(sentinel),
					`${label}: killed mid-write must leave existing sentinel untouched`,
				);
			}
		};

		const sentinel = Buffer.from("previous-good-sentinel-content");
		const makeCreateScript = (outPath: string) =>
			`const n = require(${JSON.stringify(bindingPath)}); const p = n.blockdiffCreate({ bdiffOutput: ${JSON.stringify(outPath)}, targetFile: ${JSON.stringify(target)}, baseFile: ${JSON.stringify(base)}, engine: "content", verify: true }); process.stdout.write("STARTED\\n"); p.then(() => process.stdout.write("DONE\\n"), () => process.exit(2));`;
		const makeApplyScript = (outPath: string) =>
			`const n = require(${JSON.stringify(bindingPath)}); const p = n.blockdiffApply({ bdiffInput: ${JSON.stringify(completeBdiff)}, targetFile: ${JSON.stringify(outPath)}, baseFile: ${JSON.stringify(base)}, verify: true }); process.stdout.write("STARTED\\n"); p.then(() => process.stdout.write("DONE\\n"), () => process.exit(2));`;

		// 1. Crash mid-write during create (new destination and existing destination)
		const createNewOut = join(dir, "crash-create-new.bdiff");
		const createExistingOut = join(dir, "crash-create-existing.bdiff");
		await runUntilCaughtMidWrite("create-new", "create", createNewOut, null, makeCreateScript(createNewOut));
		await runUntilCaughtMidWrite(
			"create-existing",
			"create",
			createExistingOut,
			sentinel,
			makeCreateScript(createExistingOut),
		);

		// 2. Crash mid-write during apply (new destination and existing destination)
		const applyNewOut = join(dir, "crash-apply-new.img");
		const applyExistingOut = join(dir, "crash-apply-existing.img");
		await runUntilCaughtMidWrite("apply-new", "apply", applyNewOut, null, makeApplyScript(applyNewOut));
		await runUntilCaughtMidWrite(
			"apply-existing",
			"apply",
			applyExistingOut,
			sentinel,
			makeApplyScript(applyExistingOut),
		);

		// 3. On non-Linux (named temp files), terminated children left real `.tmp` files behind, on macOS inside their
		// private `.dir` staging folders; a subsequent operation must reap every orphan temp file and folder cleanly.
		const orphans = () => readdirSync(dir).filter((f) => f.startsWith(".blockdiff-") && /\.(tmp|dir)$/u.test(f));
		if (process.platform !== "linux") {
			const beforeReap = orphans();
			assert.ok(beforeReap.length > 0, "expected killed non-Linux children to leave orphan temp files before reap");
		} else {
			// Also plant a dead-PID sibling temp file to exercise the fallback reaper on Linux O_TMPFILE hosts.
			writeFileSync(join(dir, ".blockdiff-apply-99999999-0-deadbeef.tmp"), "stale-orphan");
		}
		const tinyBase = join(dir, "tiny-base.bin");
		const tinyTarget = join(dir, "tiny-target.bin");
		const tinyBdiff = join(dir, "tiny.bdiff");
		writeFileSync(tinyBase, Buffer.alloc(4096, 0x11));
		writeFileSync(tinyTarget, Buffer.alloc(4096, 0x22));
		await blockdiffCreate({ bdiffOutput: tinyBdiff, targetFile: tinyTarget, baseFile: tinyBase, engine: "content" });
		const leaked = orphans();
		assert.deepEqual(leaked, [], `reaper must leave zero leaked temp files, found: ${leaked.join(", ")}`);
	});

	test("runs metadata-only reflink diff, hole preservation, and orphan temp reaping on XFS when ATOMIC_BLOCKDIFF_XFS_DIR is set", async () => {
		const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
		if (!xfsRoot) return;
		assert.equal(process.platform, "linux");

		mkdirSync(xfsRoot, { recursive: true });
		const dir = makeTempDir("atomic-blockdiff-xfs-", xfsRoot);
		const cap = await blockdiffProbe(dir);
		assert.equal(cap.fsType, "xfs");
		assert.equal(cap.blockMap, true);
		assert.equal(cap.wholeFileClone, true);
		assert.equal(cap.rangeClone, true);
		assert.equal(cap.recommendedEngine, "metadata-only");

		// Base = 3 blocks of 'A'; target = reflink clone with middle block punched to a hole
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		const bdiff = join(dir, "hole.bdiff");
		const restored = join(dir, "restored.img");

		writeFileSync(base, Buffer.alloc(12_288, 0x41));
		const cp = spawnSyncCollect(["cp", "--reflink=always", base, target]);
		assert.equal(cp.exitCode, 0, cp.stderr.toString());
		const punch = spawnSyncCollect(["fallocate", "-p", "-o", "4096", "-l", "4096", target]);
		assert.equal(punch.exitCode, 0, punch.stderr.toString());

		const created = await blockdiffCreate({
			bdiffOutput: bdiff,
			targetFile: target,
			baseFile: base,
			engine: "auto",
			verify: true,
		});
		assert.equal(created.engine, "metadata-only");
		assert.equal(created.sharedExtentsFound, true);
		assert.equal(created.rangeCount, 1);
		assert.equal(created.diffDataBytes, 4096);
		assert.equal(created.bdiffSha256, sha256(readFileSync(bdiff)));

		const applied = await blockdiffApply({
			bdiffInput: bdiff,
			targetFile: restored,
			baseFile: base,
			verify: true,
		});
		assert.equal(applied.usedReflink, true);
		assert.equal(applied.targetSha256, sha256(readFileSync(target)));
		assert.deepEqual(readFileSync(restored), readFileSync(target));

		// View on regular file returns Linux FIEMAP extents
		const extView = await blockdiffView(restored);
		assert.equal(extView.kind, "extents");
		assert.ok((extView.extents?.length ?? 0) >= 2);
		assert.ok(extView.extents!.some((ext) => ext.shared));

		// Dead-PID sibling temp files are reaped on the next apply
		const orphan = join(dir, ".blockdiff-apply-99999999-0-abcdef.tmp");
		writeFileSync(orphan, Buffer.from("orphan"));
		await blockdiffApply({ bdiffInput: bdiff, targetFile: join(dir, "restored2.img"), baseFile: base });
		const leftovers = readdirSync(dir).filter((name) => name.startsWith(".blockdiff-") && name.endsWith(".tmp"));
		assert.deepEqual(leftovers, []);
	});
});
