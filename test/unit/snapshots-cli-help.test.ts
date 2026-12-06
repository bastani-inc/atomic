import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";

const CLI_DOCS = join(import.meta.dirname, "../../packages/coding-agent/docs/reference/cli.md");

/** The `--snapshots-<name>` spellings `atomic` sessions use, and the option each one stands for. */
const ALIASES: Readonly<Record<string, string>> = {
	"--snapshots-storage": "--storage",
	"--snapshots-base-storage": "--base-storage",
	"--snapshots-chain": "--chain",
	"--snapshots-credential-file": "--credential-file",
	"--snapshots-base-credential-file": "--base-credential-file",
	"--snapshots-mount-helper": "--mount-helper",
	"--snapshots-engine": "--engine",
};

/** The words before the first option of a usage line, and the positional argument a test passes there. */
const POSITIONAL: Readonly<Record<string, readonly string[]>> = {
	storage: ["file:///tmp/atomic-help-test-store"],
	"base ensure": [`base-${"0".repeat(32)}`],
	"base seed": [`base-${"0".repeat(32)}`],
};

/** A value each option that takes one accepts while its command line is still being read. */
const VALUES: Readonly<Record<string, string>> = {
	"--generation": "1",
	"--grace": "1800",
	"--size": "1048576",
	"--engine": "auto",
	"--snapshots-engine": "auto",
};

interface UsageLine {
	readonly command: string;
	/** Each option of the line, and whether it takes a value. */
	readonly options: ReadonlyMap<string, boolean>;
}

/** Reads `atomic snapshots <command> [options]` lines; `<x>` or an upper-case word after an option is its value. */
function usageLines(text: string, prefix: RegExp): Map<string, UsageLine> {
	const lines = new Map<string, UsageLine>();
	for (const raw of text.split("\n")) {
		const match = prefix.exec(raw);
		if (!match) continue;
		const rest = raw.slice(match[0].length);
		const command = /^((?:base )?[a-z]+)/u.exec(rest)?.[1];
		assert.ok(command, raw);
		const options = new Map<string, boolean>();
		for (const option of rest.matchAll(/(--[a-z][a-z-]*)(?: (<[^>]+>|[A-Z][A-Z_]*))?/gu)) {
			options.set(option[1]!, option[2] !== undefined);
		}
		lines.set(command, { command, options });
	}
	return lines;
}

describe("atomic snapshots --help, the parser and the CLI reference agree", () => {
	let tempDir: string;
	let help: Map<string, UsageLine>;
	let docs: Map<string, UsageLine>;

	const run = async (args: readonly string[]) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env" },
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	beforeAll(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snapshots-help-"));
		const helpText = (await run(["--help"])).stdout;
		help = usageLines(helpText, /^ {2}atomic snapshots /u);
		const docsText = await readFile(CLI_DOCS, "utf8");
		docs = usageLines(docsText, /^atomic snapshots /u);
	});

	afterAll(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("--help and the CLI reference list the same commands with the same options", () => {
		assert.deepEqual([...help.keys()].sort(), [...docs.keys()].sort());
		for (const [command, line] of help) {
			const documented = docs.get(command)!;
			assert.deepEqual(
				[...line.options.entries()].sort(),
				[...documented.options.entries()].sort(),
				`atomic snapshots ${command}`,
			);
		}
	});

	it("each command accepts exactly the options its --help line lists, and their --snapshots-<name> spellings", async () => {
		const everyOption = new Map<string, boolean>();
		for (const line of help.values())
			for (const [option, takesValue] of line.options) everyOption.set(option, takesValue);
		for (const [alias, option] of Object.entries(ALIASES)) everyOption.set(alias, everyOption.get(option)!);

		for (const [command, line] of help) {
			const prefix = [...command.split(" "), ...(POSITIONAL[command] ?? [])];
			for (const [option, takesValue] of everyOption) {
				// `remove` is newer than the --snapshots-<name> spellings, which are on their way out: it takes only the plain names.
				const listed =
					line.options.get(option) ?? (command === "remove" ? undefined : line.options.get(ALIASES[option] ?? ""));
				const args = [
					...prefix,
					option,
					...(listed && takesValue ? [VALUES[option] ?? "x"] : []),
					"--not-an-option",
				];
				const result = await run(args);
				assert.equal(result.code, 2, args.join(" "));
				const message = option === "--json" ? JSON.parse(result.stdout).error.message : result.stderr;
				const rejected = message.includes(`: ${option}`) || message.includes(`${option} requires`);
				assert.equal(!rejected, listed !== undefined, `${args.join(" ")}: ${message}`);
				if (listed !== undefined) assert.match(message, /: --not-an-option\./u, args.join(" "));
			}
		}
	});

	it("--help names the --snapshots-<name> spellings and every exit status", async () => {
		const text = (await run(["--help"])).stdout;
		for (const alias of Object.keys(ALIASES)) {
			assert.ok(text.includes(alias.replace("--snapshots-", "--")), alias);
		}
		assert.match(text, /--snapshots-<name>/u);
		assert.match(text, /\nExit codes:\n {2}0 {2}Done, a dry run included\.\n {2}1 {2}Failed/u);
		assert.match(text, /\n {2}2 {2}Usage mistake[^\n]*\n {2}3 {2}collect deleted nothing/u);
	});
});

describe("atomic snapshots --json stays one JSON document on stdout", () => {
	let tempDir: string;

	const run = async (args: readonly string[]) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env" },
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	beforeAll(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snapshots-json-"));
	});

	afterAll(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("a usage mistake prints a JSON error with code usage and exits 2", async () => {
		const cases: readonly [readonly string[], string][] = [
			[["init", "--base", "--json"], '--base requires a value. Run "atomic snapshots --help" for usage.'],
			[
				["init", "--json"],
				'"atomic snapshots init" needs --base <baseId>. Run "atomic snapshots --help" for usage.',
			],
			[
				["save", "--json", "--bogus"],
				'Unknown option for "atomic snapshots save": --bogus. Run "atomic snapshots --help" for usage.',
			],
			[
				["restore", "--generation", "0", "--json"],
				'Invalid --generation value "0": expected a positive integer. Run "atomic snapshots --help" for usage.',
			],
			[
				["base", "create", "--size", "big", "--json"],
				'Invalid --size value "big": expected a positive whole number of bytes. Run "atomic snapshots --help" for usage.',
			],
			[
				["save", "--engine", "fast", "--json"],
				'Invalid --engine value "fast": expected auto, metadata-only, or content. Run "atomic snapshots --help" for usage.',
			],
			[["bogus", "--json"], 'Unknown snapshots subcommand "bogus". Run "atomic snapshots --help" for usage.'],
		];
		for (const [args, message] of cases) {
			const result = await run(args);
			assert.equal(result.code, 2, args.join(" "));
			assert.equal(result.stderr, "", args.join(" "));
			assert.deepEqual(JSON.parse(result.stdout), { error: { code: "usage", message } }, args.join(" "));
		}
	});

	it("without --json a usage mistake stays one line on stderr", async () => {
		const result = await run(["init", "--base"]);
		assert.equal(result.code, 2);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, 'Error: --base requires a value. Run "atomic snapshots --help" for usage.');
	});
});
