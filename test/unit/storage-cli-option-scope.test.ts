import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { parseStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";

function refusalOf(args: readonly string[]): string {
	try {
		parseStorageCommand(args);
	} catch (error) {
		return (error as Error).message;
	}
	assert.fail(`atomic storage ${args.join(" ")} was accepted`);
}

const MIGRATE_USAGE = `Usage: atomic storage migrate [--db <url> [--password-file <path> | --token-file <path> | --auth azure|aws|gcp]]
                            [--prefix <prefix>]`;

describe("options that belong to `atomic storage migrate` stay with it", () => {
	test("--snapshot-cleanup on another subcommand is an unknown option, not migrate's removal notice", () => {
		assert.equal(
			refusalOf(["export", "--snapshot-cleanup"]),
			'Unknown option --snapshot-cleanup for "storage export".\nUse "atomic storage --help" for usage.',
		);
	});

	test("--db on another subcommand is an unknown option", () => {
		assert.equal(
			refusalOf(["export", "--db", "postgres://db.example/atomic"]),
			'Unknown option --db for "storage export".\nUse "atomic storage --help" for usage.',
		);
	});

	test("a word after migrate is a usage error, not taken as an option's value", () => {
		assert.equal(refusalOf(["migrate", "extra"]), MIGRATE_USAGE);
	});

	test("migrate without --db needs no database", () => {
		assert.deepEqual(parseStorageCommand(["migrate"]), { kind: "migrate" });
	});
});
