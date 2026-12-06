import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, test } from "vitest";
import { parseArgs } from "../../packages/coding-agent/src/cli/args.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { buildInteractiveEngineArgs } from "../../packages/coding-agent/src/modes/interactive-engine/engine-args.js";

/** Each snapshot flag that takes a value, the field it sets and the error when the value is missing. */
const VALUE_FLAGS = [
	[
		"--snapshots-storage",
		"snapshotsStorage",
		"--snapshots-storage requires a storage URL (az://, s3://, gs://, or file://)",
		"s3://bucket/prefix",
	],
	[
		"--snapshots-credential-file",
		"snapshotsCredentialFile",
		"--snapshots-credential-file requires a path to a JSON credential file",
		"creds/storage.json",
	],
	[
		"--snapshots-base-storage",
		"snapshotsBaseStorage",
		"--snapshots-base-storage requires a storage URL (az://, s3://, gs://, or file://)",
		"gs://bases/team",
	],
	[
		"--snapshots-base-credential-file",
		"snapshotsBaseCredentialFile",
		"--snapshots-base-credential-file requires a path to a JSON credential file",
		"creds/bases.json",
	],
	["--snapshots-chain", "snapshotsChain", "--snapshots-chain requires a chain identifier", "team-chain"],
	["--snapshots-engine", "snapshotsEngine", "--snapshots-engine requires auto, metadata-only, or content", "content"],
] as const;

describe("atomic's snapshot flags", () => {
	test("each value flag sets its setting and leaves the next flag to be read as a flag", () => {
		for (const [flag, field, , value] of VALUE_FLAGS) {
			const parsed = parseArgs([flag, value, "--verbose"]);
			assert.equal(parsed[field], value, flag);
			assert.equal(parsed.verbose, true, `${flag}: the flag after the value is read`);
			assert.deepEqual(parsed.diagnostics, [], flag);
			assert.deepEqual(parsed.messages, [], `${flag}: the value is not a message`);
		}
	});

	test("a value flag at the end, or followed by another flag, is an error that names what it needs", () => {
		for (const [flag, field, error] of VALUE_FLAGS) {
			const atEnd = parseArgs([flag]);
			assert.deepEqual(atEnd.diagnostics, [{ type: "error", message: error }], flag);
			assert.equal(atEnd[field], undefined, flag);

			const beforeFlag = parseArgs([flag, "--verbose"]);
			assert.deepEqual(beforeFlag.diagnostics, [{ type: "error", message: error }], flag);
			assert.equal(beforeFlag[field], undefined, flag);
			assert.equal(beforeFlag.verbose, true, `${flag}: the next flag is still read`);

			const dashValue = parseArgs([flag, "-x"]);
			assert.deepEqual(
				dashValue.diagnostics,
				[
					{ type: "error", message: error },
					{ type: "error", message: "Unknown option: -x" },
				],
				`${flag} -x: a value can't start with "-", so "-x" is read as an option`,
			);
		}
	});

	test("--snapshots and --no-snapshots turn snapshots on or off for the run, the last one winning", () => {
		assert.equal(parseArgs(["--snapshots"]).snapshotsEnabled, true);
		assert.equal(parseArgs(["--no-snapshots"]).snapshotsEnabled, false);
		assert.equal(parseArgs(["--snapshots", "--no-snapshots"]).snapshotsEnabled, false);
		assert.equal(parseArgs([]).snapshotsEnabled, undefined);
	});
});

describe("the interactive engine gets the run's snapshot flags", () => {
	const engineArgs = (args: string[]) => buildInteractiveEngineArgs(parseArgs(args), SessionManager.inMemory(), {});

	test("with credential files made absolute, so the engine finds them from any folder", () => {
		const args = engineArgs([
			"--snapshots",
			"--snapshots-storage",
			"s3://bucket/prefix",
			"--snapshots-credential-file",
			"creds/storage.json",
			"--snapshots-base-storage",
			"gs://bases/team",
			"--snapshots-base-credential-file",
			"creds/bases.json",
			"--snapshots-chain",
			"team-chain",
			"--snapshots-engine",
			"content",
		]);
		const start = args.indexOf("--snapshots");
		assert.notEqual(start, -1, args.join(" "));
		assert.deepEqual(args.slice(start, start + 13), [
			"--snapshots",
			"--snapshots-storage",
			"s3://bucket/prefix",
			"--snapshots-credential-file",
			resolve("creds/storage.json"),
			"--snapshots-base-storage",
			"gs://bases/team",
			"--snapshots-base-credential-file",
			resolve("creds/bases.json"),
			"--snapshots-chain",
			"team-chain",
			"--snapshots-engine",
			"content",
		]);
	});

	test("turned off when the run turned them off, and not mentioned when the run didn't", () => {
		const off = engineArgs(["--no-snapshots"]);
		assert.ok(off.includes("--no-snapshots"), off.join(" "));
		assert.ok(!off.includes("--snapshots"), off.join(" "));
		const unset = engineArgs([]);
		assert.deepEqual(
			unset.filter((arg) => arg.startsWith("--snapshots") || arg === "--no-snapshots"),
			[],
		);
	});

	test("that the engine reads back as the same settings", () => {
		const parent = parseArgs([
			"--no-snapshots",
			"--snapshots-storage",
			"file:///tmp/store",
			"--snapshots-chain",
			"c1",
			"--snapshots-engine",
			"metadata-only",
		]);
		const child = parseArgs(buildInteractiveEngineArgs(parent, SessionManager.inMemory(), {}));
		assert.deepEqual(
			[child.snapshotsEnabled, child.snapshotsStorage, child.snapshotsChain, child.snapshotsEngine],
			[false, "file:///tmp/store", "c1", "metadata-only"],
		);
		assert.deepEqual(child.diagnostics, []);
	});
});
