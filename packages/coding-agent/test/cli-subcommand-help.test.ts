import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { runAuthCommand } from "../src/cli/auth-cli.ts";
import { runBlueprintCommand } from "../src/cli/blueprint-command.ts";
import { runIntercomCommand } from "../src/cli/intercom-command.ts";
import { runStorageCommand } from "../src/cli/storage-command.ts";
import { runMcpCommand } from "../src/extensions/mcp/cli.ts";
import { main } from "../src/main.ts";
import { handleConfigCommand } from "../src/package-manager-cli.ts";
import {
	handlePackageCommandParseOutcome,
	type PackageCommand,
	parsePackageCommand,
	printPackageCommandHelp,
} from "../src/package-manager-cli-parser.ts";

const tempDirs: string[] = [];

afterEach(() => {
	process.exitCode = undefined;
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CLI subcommand and sub-subcommand --help / -h sweep", () => {
	test.each([
		["install", "--help"],
		["install", "-h"],
		["remove", "--help"],
		["remove", "-h"],
		["uninstall", "--help"],
		["uninstall", "-h"],
		["update", "--help"],
		["update", "-h"],
		["list", "--help"],
		["list", "-h"],
	])("package command %s %s prints help to stdout and exits 0", (subcommand, flag) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args) => stdout.push(args.map(String).join(" ")));
		vi.spyOn(console, "error").mockImplementation((...args) => stderr.push(args.map(String).join(" ")));

		const parsed = parsePackageCommand([subcommand, flag]);
		assert.ok(parsed);
		assert.equal(handlePackageCommandParseOutcome(parsed), true);
		assert.equal(process.exitCode ?? 0, 0);
		assert.match(stdout.join("\n"), /Usage:/);
		assert.equal(stderr.join(""), "");
	});

	test.each(["--help", "-h"])("config %s prints help to stdout and exits 0", async (flag) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args) => stdout.push(args.map(String).join(" ")));
		vi.spyOn(console, "error").mockImplementation((...args) => stderr.push(args.map(String).join(" ")));

		const handled = await handleConfigCommand(["config", flag]);
		assert.equal(handled, true);
		assert.equal(process.exitCode ?? 0, 0);
		assert.match(stdout.join("\n"), /Usage:/);
		assert.equal(stderr.join(""), "");
	});

	test.each([
		[["auth"]],
		[["auth", "help"]],
		[["auth", "--help"]],
		[["auth", "-h"]],
		[["auth", "login", "--help"]],
		[["auth", "login", "-h"]],
		[["auth", "logout", "--help"]],
		[["auth", "logout", "-h"]],
		[["auth", "print-api-key", "--help"]],
		[["auth", "print-api-key", "-h"]],
		[["auth", "print-bearer-token", "--help"]],
		[["auth", "print-bearer-token", "-h"]],
		[["auth", "check", "--help"]],
		[["auth", "check", "-h"]],
	])("auth command %j prints help to stderr with empty stdout and exits 0", async (argv) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args) => stdout.push(args.map(String).join(" ")));
		vi.spyOn(console, "error").mockImplementation((...args) => stderr.push(args.map(String).join(" ")));

		const handled = await runAuthCommand(argv);
		assert.equal(handled, true);
		assert.equal(process.exitCode ?? 0, 0);
		assert.equal(stdout.join(""), "");
		assert.match(stderr.join("\n"), /Usage:\n\s+atomic auth login/);
	});

	test.each([
		[[]],
		[["help"]],
		[["--help"]],
		[["-h"]],
		[["add", "--help"]],
		[["add", "-h"]],
		[["add", "demo", "--help"]],
		[["remove", "--help"]],
		[["remove", "-h"]],
		[["list", "--help"]],
		[["list", "-h"]],
		[["login", "--help"]],
		[["login", "-h"]],
		[["logout", "--help"]],
		[["logout", "-h"]],
	])("mcp %j prints help to stdout and exits 0", async (args) => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-mcp-"));
		tempDirs.push(dir);
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await runMcpCommand(args, {
			cwd: dir,
			agentDir: join(dir, "agent"),
			log: (line) => stdout.push(line),
			error: (line) => stderr.push(line),
		});
		assert.equal(exitCode, 0);
		assert.match(stdout.join("\n"), /Usage:/);
		assert.equal(stderr.join(""), "");
	});

	test("mcp add passes --help after -- to the server command instead of printing MCP help", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-mcp-add-"));
		tempDirs.push(dir);
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await runMcpCommand(["add", "demo", "--", "my-mcp-bin", "--help"], {
			cwd: dir,
			agentDir,
			log: (line) => stdout.push(line),
			error: (line) => stderr.push(line),
		});
		assert.equal(exitCode, 0, stderr.join("\n"));
		assert.equal(stderr.join(""), "");
		const saved = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")) as {
			mcpServers: Record<string, { command: string; args?: string[] }>;
		};
		assert.deepEqual(saved.mcpServers.demo, { command: "my-mcp-bin", args: ["--help"] });
	});

	test("mcp add passes --help as --description value instead of printing MCP help", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-mcp-desc-"));
		tempDirs.push(dir);
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await runMcpCommand(["add", "demo", "--description", "--help", "--url", "https://example.com"], {
			cwd: dir,
			agentDir,
			log: (line) => stdout.push(line),
			error: (line) => stderr.push(line),
		});
		assert.equal(exitCode, 0, stderr.join("\n"));
		assert.equal(stderr.join(""), "");
		const saved = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")) as {
			mcpServers: Record<string, { url: string; description?: string }>;
		};
		assert.deepEqual(saved.mcpServers.demo, { url: "https://example.com", description: "--help" });
	});

	test.each([
		[[]],
		[["help"]],
		[["--help"]],
		[["-h"]],
		[["status", "--help"]],
		[["status", "-h"]],
		[["join", "--help"]],
		[["join", "-h"]],
		[["migrate", "--help"]],
		[["migrate", "-h"]],
		[["export", "--help"]],
		[["export", "-h"]],
		[["import", "--help"]],
		[["import", "-h"]],
	])("storage %j prints help to stdout and exits 0", async (args) => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-storage-"));
		tempDirs.push(dir);
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await runStorageCommand(args, {
			cwd: dir,
			agentDir: join(dir, "agent"),
			log: (line) => stdout.push(line),
			error: (line) => stderr.push(line),
		});
		assert.equal(exitCode, 0);
		assert.match(stdout.join("\n"), /Usage:/);
		assert.equal(stderr.join(""), "");
	});

	test.each([
		[[]],
		[["help"]],
		[["--help"]],
		[["-h"]],
		[["status", "--help"]],
		[["status", "-h"]],
		[["restart", "--help"]],
		[["restart", "-h"]],
		[["upgrade", "--help"]],
		[["upgrade", "-h"]],
	])("intercom %j prints help to stdout and exits 0", async (args) => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-intercom-"));
		tempDirs.push(dir);
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await runIntercomCommand(args, {
			agentDir: join(dir, "agent"),
			log: (line) => stdout.push(line),
			error: (line) => stderr.push(line),
		});
		assert.equal(exitCode, 0);
		assert.match(stdout.join("\n"), /Usage:/);
		assert.equal(stderr.join(""), "");
	});

	test.each([
		[[]],
		[["help"]],
		[["--help"]],
		[["-h"]],
		[["cache-key", "--help"]],
		[["cache-key", "-h"]],
		[["prebuild", "--help"]],
		[["prebuild", "-h"]],
	])("blueprint %j prints help to stdout and exits 0", async (args) => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-blueprint-"));
		tempDirs.push(dir);
		const stdout: string[] = [];
		const stderr: string[] = [];

		const exitCode = await runBlueprintCommand(args, {
			cwd: dir,
			agentDir: join(dir, "agent"),
			stdout: (text) => stdout.push(text),
			stderr: (text) => stderr.push(text),
		});
		assert.equal(exitCode, 0);
		assert.match(stdout.join(""), /Usage:/);
		assert.equal(stderr.join(""), "");
	});

	test("usage --help / -h prints full help to stdout (exit 0) and invalid flag prints short usage to stderr (exit 2)", async () => {
		class ExitSignal extends Error {
			readonly code: number | string | null | undefined;
			constructor(code: number | string | null | undefined) {
				super(`exit ${String(code)}`);
				this.code = code;
			}
		}
		const capture = (stream: NodeJS.WriteStream) => {
			const chunks: string[] = [];
			vi.spyOn(stream, "write").mockImplementation(((
				chunk: string | Uint8Array,
				encodingOrDone?: BufferEncoding | ((error?: Error | null) => void),
				done?: (error?: Error | null) => void,
			) => {
				chunks.push(String(chunk));
				(typeof encodingOrDone === "function" ? encodingOrDone : done)?.();
				return true;
			}) as typeof stream.write);
			return () => chunks.join("");
		};
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-usage-"));
		tempDirs.push(dir);
		const runUsage = async (argv: string[]) => {
			process.exitCode = undefined;
			vi.restoreAllMocks();
			vi.stubEnv("ATOMIC_CODING_AGENT_DIR", join(dir, "agent"));
			vi.stubEnv("ATOMIC_OFFLINE", "1");
			vi.stubEnv("ATOMIC_SKIP_VERSION_CHECK", "1");
			const stdout = capture(process.stdout);
			const stderr = capture(process.stderr);
			vi.spyOn(process, "exit").mockImplementation(((code?: number | string | null) => {
				throw new ExitSignal(code);
			}) as typeof process.exit);
			const exit = await main(argv).then(
				() => undefined,
				(error: unknown) => error,
			);
			assert.ok(exit instanceof ExitSignal, `main(${JSON.stringify(argv)}) did not exit: ${String(exit)}`);
			return { code: exit.code, stdout: stdout(), stderr: stderr() };
		};

		for (const flag of ["--help", "-h"]) {
			const res = await runUsage(["usage", flag]);
			assert.equal(res.code, 0, flag);
			assert.equal(res.stderr, "", flag);
			for (const expected of [
				"Usage:",
				"Options:",
				"--json",
				"--offline",
				"-h, --help",
				"Examples:",
				"Exit codes:",
			]) {
				assert.ok(res.stdout.includes(expected), `usage ${flag} missing ${expected}`);
			}
		}

		const bad = await runUsage(["usage", "--bogus"]);
		assert.equal(bad.code, 2);
		assert.equal(bad.stdout, "");
		assert.match(bad.stderr, /^Usage: \S+ usage \[--json\] \[--offline\]\n$/);
	});

	test("package commands list per-command exit codes, -h/--help, and realistic examples", async () => {
		const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
		const commands: readonly PackageCommand[] = ["install", "remove", "update", "list"];
		for (const command of commands) {
			const spy = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				printPackageCommandHelp(command);
				const text = stripAnsi(spy.mock.calls.map(([line]) => String(line)).join("\n"));
				assert.ok(text.includes("Options:"), `${command} missing Options:`);
				assert.ok(text.includes("-h, --help"), `${command} missing -h, --help`);
				assert.ok(text.includes("Examples:"), `${command} missing Examples:`);
				assert.ok(text.includes("Exit codes:"), `${command} missing Exit codes:`);
				assert.ok(!text.includes("config has no terminal"), `${command} shouldn't mention config terminal error`);
				assert.ok(!text.includes("@foo/bar"), `${command} shouldn't use @foo/bar placeholder`);
			} finally {
				spy.mockRestore();
			}
		}

		const configSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const handled = await handleConfigCommand(["config", "--help"]);
			assert.equal(handled, true);
			const text = stripAnsi(configSpy.mock.calls.map(([line]) => String(line)).join("\n"));
			assert.ok(text.includes("Exit codes:"));
			assert.ok(text.includes("config has no terminal"));
		} finally {
			configSpy.mockRestore();
		}
	});

	test("storage --help documents every option from its usage block plus examples and exit codes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-storage-opts-"));
		tempDirs.push(dir);
		const stdout: string[] = [];
		const exitCode = await runStorageCommand(["--help"], {
			cwd: dir,
			agentDir: join(dir, "agent"),
			log: (line) => stdout.push(line),
		});
		assert.equal(exitCode, 0);
		const text = stdout.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
		const usageBlock = text.split("Commands:")[0] ?? "";
		const optionsBlock = text.split("Options:")[1]?.split("Examples:")[0] ?? "";
		assert.ok(text.includes("Examples:"), "storage --help missing Examples:");
		assert.ok(text.includes("Exit codes:"), "storage --help missing Exit codes:");
		const usageFlags = [...new Set([...usageBlock.matchAll(/--[a-z][a-z0-9-]*/gu)].map((match) => match[0]))].sort();
		const optionFlags = new Set(
			[...optionsBlock.matchAll(/^ {2}(?:-[a-z], )?(--[a-z][a-z0-9-]*)\b/gmu)].map((match) => match[1]!),
		);
		const missing = usageFlags.filter((flag) => !optionFlags.has(flag));
		assert.deepEqual(missing, [], `storage --help Options missing flags from Usage: ${missing.join(", ")}`);
	});

	test("blueprint --help and mcp --help include examples and exit codes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-help-contracts-"));
		tempDirs.push(dir);
		let blueprintOut = "";
		assert.equal(
			await runBlueprintCommand(["--help"], {
				cwd: dir,
				agentDir: join(dir, "agent"),
				stdout: (chunk) => {
					blueprintOut += chunk;
				},
			}),
			0,
		);
		for (const expected of ["Usage:", "Options:", "--format", "Examples:", "Exit codes:"]) {
			assert.ok(blueprintOut.includes(expected), `blueprint --help missing ${expected}`);
		}

		const mcpLines: string[] = [];
		assert.equal(
			await runMcpCommand(["--help"], {
				cwd: dir,
				agentDir: join(dir, "agent"),
				log: (line) => mcpLines.push(line),
			}),
			0,
		);
		const mcpText = mcpLines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
		for (const expected of ["Usage:", "Commands:", "Examples:", "Exit codes:", "client ID"]) {
			assert.ok(mcpText.includes(expected), `mcp --help missing ${expected}`);
		}
	});
});
