import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { parseBlockdiffCommand, runBlockdiffCommand } from "../src/cli/blockdiff-command.js";

const dirs: string[] = [];

function makeDir(prefix: string, baseDir = tmpdir()): string {
	const dir = mkdtempSync(join(baseDir, prefix));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) {
		rmSync(dirs.pop()!, { recursive: true, force: true });
	}
});

describe("atomic blockdiff CLI", () => {
	test("parses upstream argument shapes and rejects malformed options", () => {
		assert.deepEqual(parseBlockdiffCommand([]), { kind: "help" });
		assert.deepEqual(parseBlockdiffCommand(["--help"]), { kind: "help" });
		assert.deepEqual(parseBlockdiffCommand(["create", "out.bdiff", "vm.img", "--base", "base.img", "--verify"]), {
			kind: "create",
			bdiffOutput: "out.bdiff",
			targetFile: "vm.img",
			baseFile: "base.img",
			engine: "auto",
			verify: true,
			verbose: false,
			json: false,
		});
		assert.deepEqual(
			parseBlockdiffCommand(["apply", "in.bdiff", "vm2.img", "--base=base.img", "--verify", "--json"]),
			{
				kind: "apply",
				bdiffInput: "in.bdiff",
				targetFile: "vm2.img",
				baseFile: "base.img",
				allowNoBase: false,
				expectedBaseSha256: undefined,
				verify: true,
				json: true,
			},
		);
		assert.deepEqual(parseBlockdiffCommand(["apply", "compact.bdiff", "out.img", "--no-base"]), {
			kind: "apply",
			bdiffInput: "compact.bdiff",
			targetFile: "out.img",
			baseFile: undefined,
			allowNoBase: true,
			expectedBaseSha256: undefined,
			verify: false,
			json: false,
		});
		assert.equal(parseBlockdiffCommand(["apply", "a", "b", "--base", "c", "--no-base"]).kind, "error");
		assert.deepEqual(parseBlockdiffCommand(["view", "in.bdiff", "0x2000"]), {
			kind: "view",
			inputFile: "in.bdiff",
			offset: "0x2000",
			json: false,
		});
		assert.deepEqual(parseBlockdiffCommand(["probe"]), {
			kind: "probe",
			dir: undefined,
			json: false,
		});
		assert.equal(parseBlockdiffCommand(["bogus"]).kind, "error");
		assert.equal(parseBlockdiffCommand(["create", "only-one"]).kind, "error");
		assert.equal(parseBlockdiffCommand(["create", "a", "b", "--engine", "nope"]).kind, "error");
		assert.equal(parseBlockdiffCommand(["apply", "a", "b", "--expected-base-sha256", "xyz"]).kind, "error");
	});

	test("runs create, view, apply, and probe end-to-end with text and JSON output", async () => {
		const dir = makeDir("atomic-blockdiff-cli-");
		const baseBytes = Buffer.alloc(12_288, 0x31);
		const targetBytes = Buffer.from(baseBytes);
		targetBytes.fill(0x39, 4096, 8192);
		writeFileSync(join(dir, "base.img"), baseBytes);
		writeFileSync(join(dir, "target.img"), targetBytes);
		const baseSha = createHash("sha256").update(baseBytes).digest("hex");

		let out = "";
		let err = "";
		const run = (args: string[]) => {
			out = "";
			err = "";
			return runBlockdiffCommand(args, {
				cwd: dir,
				stdout: (text) => {
					out += text;
				},
				stderr: (text) => {
					err += text;
				},
			});
		};

		// Help exits 0
		assert.equal(await run(["--help"]), 0);
		assert.ok(out.includes("atomic blockdiff create"));
		assert.equal(err, "");

		// Bad usage exits 2
		assert.equal(await run(["unknown-cmd"]), 2);
		assert.ok(err.includes("Unknown command"));

		// Probe --json
		assert.equal(await run(["probe", ".", "--json"]), 0);
		const probed = JSON.parse(out) as { recommendedEngine: string; blockSize: number };
		assert.equal(probed.blockSize, 4096);
		assert.ok(["metadata-only", "clone-base", "content"].includes(probed.recommendedEngine));

		// Create --verify --json returns bdiffSha256
		assert.equal(
			await run([
				"create",
				"snap.bdiff",
				"target.img",
				"--base",
				"base.img",
				"--engine",
				"content",
				"--verify",
				"--json",
			]),
			0,
		);
		const created = JSON.parse(out) as {
			engine: string;
			rangeCount: number;
			diffDataBytes: number;
			bdiffSha256?: string;
		};
		assert.equal(created.engine, "content");
		assert.equal(created.rangeCount, 1);
		assert.equal(created.diffDataBytes, 4096);
		assert.equal(
			created.bdiffSha256,
			createHash("sha256")
				.update(readFileSync(join(dir, "snap.bdiff")))
				.digest("hex"),
		);

		if (process.platform === "linux") {
			assert.equal(await run(["create", "auto.bdiff", "target.img", "--base", "base.img", "--json"]), 0);
			const fallback = JSON.parse(out) as { engine: string; fallbackReason?: string };
			assert.equal(fallback.engine, "content");
			assert.ok(fallback.fallbackReason);
			assert.equal(Object.hasOwn(fallback, "engineReason"), false);
		}

		// View (text + JSON)
		assert.equal(await run(["view", "snap.bdiff", "0x1000"]), 0);
		assert.ok(out.includes("BDiff File:"));
		assert.ok(out.includes(">0: offset=0x1000 length=0x1000"));
		assert.equal(await run(["view", "snap.bdiff", "--json"]), 0);
		const viewed = JSON.parse(out) as {
			kind: string;
			count: number;
			ranges: Array<{ logicalOffset: number; length: number }>;
		};
		assert.equal(viewed.kind, "bdiff");
		assert.equal(viewed.count, 1);
		assert.deepEqual(viewed.ranges, [{ logicalOffset: 4096, length: 4096 }]);

		// Apply with expected SHA-256 and --verify succeeds and prints sha256 + singular "1 range"
		assert.equal(
			await run([
				"apply",
				"snap.bdiff",
				"restored.img",
				"--base",
				"base.img",
				"--expected-base-sha256",
				baseSha,
				"--verify",
			]),
			0,
		);
		assert.ok(out.includes("Applied snap.bdiff to restored.img"));
		assert.ok(out.includes("1 range,"));
		assert.ok(out.includes(`sha256=${createHash("sha256").update(targetBytes).digest("hex")}`));
		assert.deepEqual(readFileSync(join(dir, "restored.img")), targetBytes);

		// Apply without --base when header expects a non-empty base exits 1 with BASE_SIZE_MISMATCH
		// and does not suggest --no-base in the error message.
		assert.equal(await run(["apply", "snap.bdiff", "missing-base.img"]), 1);
		assert.ok(err.includes("Error (BASE_SIZE_MISMATCH):"));
		assert.ok(err.includes("--base"));
		assert.ok(!err.includes("--no-base"));

		// Upstream-style compact .bdiff (base_size == target_size) restores with explicit --no-base
		const compactBuf = Buffer.alloc(4096 + 4096);
		compactBuf.write("BDIFFv1\0", 0, "ascii");
		compactBuf.writeBigUInt64LE(4096n, 8);
		compactBuf.writeBigUInt64LE(4096n, 16);
		compactBuf.writeBigUInt64LE(1n, 24);
		compactBuf.writeBigUInt64LE(0n, 32);
		compactBuf.writeBigUInt64LE(4096n, 40);
		compactBuf.fill(0x55, 4096, 8192);
		writeFileSync(join(dir, "upstream-compact.bdiff"), compactBuf);
		assert.equal(await run(["apply", "upstream-compact.bdiff", "upstream-out.img"]), 1);
		assert.ok(err.includes("Error (BASE_SIZE_MISMATCH):"));
		assert.equal(await run(["apply", "upstream-compact.bdiff", "upstream-out.img", "--no-base"]), 0);
		assert.deepEqual(readFileSync(join(dir, "upstream-out.img")), Buffer.alloc(4096, 0x55));

		// Apply with wrong SHA-256 exits 1
		assert.equal(
			await run([
				"apply",
				"snap.bdiff",
				"refused.img",
				"--base",
				"base.img",
				"--expected-base-sha256",
				"0".repeat(64),
			]),
			1,
		);
		assert.ok(err.includes("Error (BASE_HASH_MISMATCH):"));
	});

	test.skipIf(process.platform === "win32")(
		"apply refuses an output folder other accounts can change unless it is sticky, and writes nothing there",
		async () => {
			const dir = makeDir("atomic-blockdiff-folders-");
			const baseBytes = Buffer.alloc(8192, 0x31);
			const targetBytes = Buffer.alloc(8192, 0x39);
			writeFileSync(join(dir, "base.img"), baseBytes);
			writeFileSync(join(dir, "target.img"), targetBytes);
			let err = "";
			const run = (args: string[]) => {
				err = "";
				return runBlockdiffCommand(args, {
					cwd: dir,
					stdout: () => {},
					stderr: (text) => {
						err += text;
					},
				});
			};
			assert.equal(
				await run(["create", "snap.bdiff", "target.img", "--base", "base.img", "--engine", "content"]),
				0,
			);
			const folder = (name: string, mode: number) => {
				const path = join(dir, name);
				mkdirSync(path);
				chmodSync(path, mode);
				return path;
			};
			const shared = folder("shared", 0o777);
			const sticky = folder("sticky", 0o1777);
			const own = folder("own", 0o755);

			assert.equal(await run(["apply", "snap.bdiff", join("shared", "out.img"), "--base", "base.img"]), 1);
			const real = realpathSync(shared);
			assert.ok(err.startsWith("Error (UNSAFE_OUTPUT_FOLDER): Atomic won't write '"), err);
			assert.ok(
				err.includes(`the folder '${real}' can be changed by other accounts (mode 0777) and isn't sticky`),
				err,
			);
			assert.ok(err.includes(`Fix it with: chmod o-w ${real} (or chmod +t ${real} to keep it shared)`), err);
			assert.deepEqual(readdirSync(shared), []);

			for (const ok of [sticky, own]) {
				assert.equal(await run(["apply", "snap.bdiff", join(ok, "out.img"), "--base", "base.img"]), 0, err);
				assert.deepEqual(readFileSync(join(ok, "out.img")), targetBytes);
				assert.deepEqual(readdirSync(ok), ["out.img"]);
			}
		},
	);
});
