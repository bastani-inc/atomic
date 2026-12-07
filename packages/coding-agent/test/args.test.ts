import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { parseArgs, printHelp } from "../src/cli/args.ts";
import { allToolNames, defaultToolSelectionFor } from "../src/core/tools/index.ts";

describe("parseArgs", () => {
	test("parses --no-mcp alongside tool patterns", () => {
		const result = parseArgs(["--no-mcp", "--tools", "read,mcp__docs__*", "--exclude-tools", "mcp__docs__delete*"]);
		assert.equal(result.noMcp, true);
		assert.deepEqual(result.tools, ["read", "mcp__docs__*"]);
		assert.deepEqual(result.excludeTools, ["mcp__docs__delete*"]);
		assert.equal(result.unknownFlags.size, 0);
	});
	describe("--version flag", () => {
		test("parses --version flag", () => {
			const result = parseArgs(["--version"]);
			expect(result.version).toBe(true);
		});

		test("parses -v shorthand", () => {
			const result = parseArgs(["-v"]);
			expect(result.version).toBe(true);
		});

		test("--version takes precedence over other args", () => {
			const result = parseArgs(["--version", "--help", "some message"]);
			expect(result.version).toBe(true);
			expect(result.help).toBe(true);
			expect(result.messages).toContain("some message");
		});
	});

	describe("--help flag", () => {
		test("distinguishes mandatory Intercom loading from tool selection", () => {
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				printHelp();
				const help = output.mock.calls.map(([text]) => String(text)).join("\n");
				assert.match(help, /--no-tools, -nt\s+Disable every tool, including Intercom/);
				assert.match(help, /Intercom follows the allowlist and exclusions/);
				assert.match(
					help,
					/--no-extensions, -ne\s+Load no extensions from settings, packages or extensions folders; built-ins and -e\s+still load/,
				);
				assert.match(
					help,
					/--no-builtin-extensions\s+Load none of Atomic's optional built-in extensions[^;]*; mandatory Intercom and -e builtin:<name> still load/,
				);
				assert.doesNotMatch(help, /mandatory intercom remains|intercom cannot be excluded/i);
			} finally {
				output.mockRestore();
			}
		});

		test("lists the storage, intercom and snapshots commands (#3857, #4320)", () => {
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				printHelp();
				const help = output.mock.calls.map(([text]) => String(text)).join("\n");
				assert.match(
					help,
					/storage <command>\s+Check and set up session storage; export and import sessions; free disk space/,
				);
				assert.doesNotMatch(help, /\bteam status\b/);
				assert.doesNotMatch(help, /worker <command>|\/worker\/|workflow/i);
				assert.match(help, /intercom <command>\s+Show, restart, or upgrade this machine's Intercom broker/);
				assert.match(help, /snapshots <command>\s+Save, restore, and roll back worktree snapshots/);
				assert.match(help, /<command> --help\s+Show help for a command/);
				assert.doesNotMatch(help, /ATOMIC_PROFILE|ATOMIC_TEAM_|libSQL|team join/);
			} finally {
				output.mockRestore();
			}
		});

		test("the README and the CLI reference list the same subcommands, in the same words, as --help", () => {
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			let help: string;
			try {
				printHelp();
				help = output.mock.calls.map(([text]) => String(text)).join("\n");
			} finally {
				output.mockRestore();
			}
			const plain = (text: string) =>
				text
					.replace(/\u001b\[[0-9;]*m/g, "")
					.replaceAll("`", "")
					.replace(/\s+/g, " ")
					.trim();
			const commands = help
				.slice(help.indexOf("Commands:"), help.indexOf("Options:"))
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.startsWith("atomic ") && !line.startsWith("atomic <command> --help"))
				.map((line) => {
					const [command = "", description = ""] = line.split(/\s{2,}/);
					return `${plain(command)} | ${plain(description)}`;
				});
			const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
			const block = readme.slice(readme.indexOf("`atomic --help` lists the following subcommands:"));
			const readmeLines = block
				.slice(block.indexOf("```text") + "```text".length, block.indexOf("```", block.indexOf("```text") + 3))
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.startsWith("atomic ") && !line.startsWith("atomic <command> --help"))
				.map((line) => {
					const [command = "", description = ""] = line.split(/\s{2,}/);
					return `${plain(command)} | ${plain(description)}`;
				});
			const reference = readFileSync(new URL("../docs/reference/cli.md", import.meta.url), "utf8");
			const tableRows = [...reference.matchAll(/^\| \[`(atomic [^`]+)`\]\(#[^)]+\) \| (.+) \|$/gm)].map(
				([, command = "", description = ""]) => `${plain(command)} | ${plain(description)}`,
			);
			assert.ok(commands.length > 10, help);
			assert.deepEqual(readmeLines, commands);
			assert.deepEqual(tableRows, commands);
		});

		test("lists blueprint cache-key and no longer lists the removed blueprint prebuild command", () => {
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				printHelp();
				const help = output.mock.calls.map(([text]) => String(text)).join("\n");
				assert.match(help, /atomic blueprint cache-key\s+/);
				assert.doesNotMatch(help, /blueprint prebuild/);
			} finally {
				output.mockRestore();
			}
		});

		test("derives summary and Built-in Tool Names from the real tool registry, including kill and codemode", () => {
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				printHelp();
				const help = output.mock.calls.map(([text]) => String(text)).join("\n");
				const firstLine = help.split("\n")[0] ?? "";
				const expectedDefaults = defaultToolSelectionFor(false);
				assert.ok(expectedDefaults.includes("kill"), "kill must be a default built-in tool");
				assert.ok(expectedDefaults.includes("codemode"), "codemode must be a default built-in tool");
				assert.match(firstLine, new RegExp(`with ${expectedDefaults.join(", ")} tools`));

				const section = help.split("Built-in Tool Names:")[1] ?? "";
				assert.notEqual(section, "", "help must include Built-in Tool Names section");
				const listedNames = [...section.matchAll(/^ {2}([a-z_]+)\s+- /gmu)].map((match) => match[1]!);
				const expectedBuiltinHelpTools = [...new Set([...allToolNames, ...defaultToolSelectionFor(false)])];
				assert.ok(expectedBuiltinHelpTools.includes("kill"));
				assert.ok(expectedBuiltinHelpTools.includes("codemode"));
				assert.deepEqual([...listedNames].sort(), [...expectedBuiltinHelpTools].sort());
				assert.equal(listedNames.length, new Set(listedNames).size, "Built-in Tool Names must have no duplicates");
			} finally {
				output.mockRestore();
			}
		});

		test("marks every tool that starts enabled as a default in Built-in Tool Names, and no other", () => {
			const output = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				printHelp();
				const help = output.mock.calls.map(([text]) => String(text)).join("\n");
				const section = help.split("Built-in Tool Names:")[1] ?? "";
				const lines = new Map(
					[...section.matchAll(/^ {2}([a-z_]+)\s+- (.*)$/gmu)].map((match) => [match[1]!, match[2]!]),
				);
				const startsEnabled = new Set<string>(defaultToolSelectionFor(true));
				for (const [name, description] of lines) {
					if (startsEnabled.has(name)) assert.match(description, /\(default\b/, `${name} starts enabled`);
					else assert.doesNotMatch(description, /\(default\b/, `${name} starts disabled`);
				}
			} finally {
				output.mockRestore();
			}
		});

		test("parses --help flag", () => {
			const result = parseArgs(["--help"]);
			expect(result.help).toBe(true);
		});

		test("parses -h shorthand", () => {
			const result = parseArgs(["-h"]);
			expect(result.help).toBe(true);
		});
	});

	describe("--print flag", () => {
		test("parses --print flag", () => {
			const result = parseArgs(["--print"]);
			expect(result.print).toBe(true);
		});

		test("parses -p shorthand", () => {
			const result = parseArgs(["-p"]);
			expect(result.print).toBe(true);
		});

		test("parses prompt after -p even when it starts with YAML frontmatter", () => {
			const prompt = "---\ntitle: hello\n---\nSay hi.";
			const result = parseArgs(["-p", prompt]);
			expect(result.print).toBe(true);
			expect(result.messages).toEqual([prompt]);
			expect(result.unknownFlags.size).toBe(0);
		});

		test("does not consume options after -p as prompts", () => {
			const result = parseArgs(["-p", "--provider", "openai", "Say hi."]);
			expect(result.print).toBe(true);
			expect(result.provider).toBe("openai");
			expect(result.messages).toEqual(["Say hi."]);
		});
	});

	describe("--continue flag", () => {
		test("parses --continue flag", () => {
			const result = parseArgs(["--continue"]);
			expect(result.continue).toBe(true);
		});

		test("parses -c shorthand", () => {
			const result = parseArgs(["-c"]);
			expect(result.continue).toBe(true);
		});
	});

	describe("--resume flag", () => {
		test("parses --resume flag", () => {
			const result = parseArgs(["--resume"]);
			expect(result.resume).toBe(true);
		});

		test("parses -r shorthand", () => {
			const result = parseArgs(["-r"]);
			expect(result.resume).toBe(true);
		});
	});

	describe("flags with values", () => {
		test("parses --provider", () => {
			const result = parseArgs(["--provider", "openai"]);
			expect(result.provider).toBe("openai");
		});

		test("parses --model", () => {
			const result = parseArgs(["--model", "gpt-4o"]);
			expect(result.model).toBe("gpt-4o");
		});

		test("parses --api-key", () => {
			const result = parseArgs(["--api-key", "sk-test-key"]);
			expect(result.apiKey).toBe("sk-test-key");
		});

		test("parses --system-prompt", () => {
			const result = parseArgs(["--system-prompt", "You are a helpful assistant"]);
			expect(result.systemPrompt).toBe("You are a helpful assistant");
		});

		test("parses --append-system-prompt", () => {
			const result = parseArgs(["--append-system-prompt", "Additional context"]);
			expect(result.appendSystemPrompt).toEqual(["Additional context"]);
		});

		test("parses multiple --append-system-prompt flags", () => {
			const result = parseArgs(["--append-system-prompt", "Context A", "--append-system-prompt", "Context B"]);
			expect(result.appendSystemPrompt).toEqual(["Context A", "Context B"]);
		});

		test("parses --session", () => {
			const result = parseArgs(["--session", "/path/to/session.jsonl"]);
			expect(result.session).toBe("/path/to/session.jsonl");
		});

		test("parses --session-id", () => {
			const result = parseArgs(["--session-id", "orchestrated-session"]);
			expect(result.sessionId).toBe("orchestrated-session");
		});

		test("parses --fork", () => {
			const result = parseArgs(["--fork", "1234abcd"]);
			expect(result.fork).toBe("1234abcd");
			expect(result.messages).toEqual([]);
		});

		test("parses --export", () => {
			const result = parseArgs(["--export", "session.jsonl"]);
			expect(result.export).toBe("session.jsonl");
		});

		test("parses --thinking", () => {
			const result = parseArgs(["--thinking", "high"]);
			expect(result.thinking).toBe("high");
		});

		test("parses the max thinking level", () => {
			const result = parseArgs(["--thinking", "max"]);
			expect(result.thinking).toBe("max");
		});

		test("parses --models as comma-separated list", () => {
			const result = parseArgs(["--models", "gpt-4o,claude-sonnet,gemini-pro"]);
			expect(result.models).toEqual(["gpt-4o", "claude-sonnet", "gemini-pro"]);
		});

		test("ignores empty entries in --models (pi #10334)", () => {
			assert.deepEqual(parseArgs(["--models", "gpt-4o, ,claude-sonnet,"]).models, ["gpt-4o", "claude-sonnet"]);
			assert.deepEqual(parseArgs(["--models", ", ,"]).models, []);
		});

		test("rejects --no-fallback together with --fallback-models (#4223)", () => {
			const result = parseArgs([
				"--no-fallback",
				"--fallback-models",
				"openai/gpt-5.5:high, anthropic/claude-opus-4-8",
			]);
			assert.deepEqual(result.fallbackModels, ["openai/gpt-5.5:high", "anthropic/claude-opus-4-8"]);
			assert.deepEqual(result.diagnostics, [
				{ type: "error", message: "--no-fallback cannot be combined with --fallback-models" },
			]);
		});
	});

	// Issue #9045
	describe("--mode flag", () => {
		test.each(["text", "json", "rpc"] as const)("parses --mode %s", (mode) => {
			const result = parseArgs(["--mode", mode]);
			expect(result.mode).toBe(mode);
			expect(result.diagnostics).toEqual([]);
		});

		test.each(["yaml", ""])("rejects invalid --mode value %j", (mode) => {
			const result = parseArgs(["--mode", mode, "--version"]);
			expect(result.mode).toBeUndefined();
			expect(result.version).toBe(true);
			expect(result.messages).toEqual([]);
			expect(result.unknownFlags.size).toBe(0);
			expect(result.diagnostics).toEqual([
				{ type: "error", message: `Invalid mode "${mode}". Valid values: text, json, rpc` },
			]);
		});

		test("reports a missing --mode value", () => {
			const result = parseArgs(["--mode"]);
			expect(result.mode).toBeUndefined();
			expect(result.unknownFlags.size).toBe(0);
			expect(result.diagnostics).toEqual([{ type: "error", message: "--mode requires text, json, or rpc" }]);
		});

		test("does not consume another option as a --mode value", () => {
			const result = parseArgs(["--mode", "--version"]);
			expect(result.mode).toBeUndefined();
			expect(result.version).toBe(true);
			expect(result.unknownFlags.size).toBe(0);
			expect(result.diagnostics).toEqual([{ type: "error", message: "--mode requires text, json, or rpc" }]);
		});

		test("reports an invalid --mode value after a valid one", () => {
			const result = parseArgs(["--mode", "json", "--mode", "yaml"]);
			expect(result.diagnostics).toEqual([
				{ type: "error", message: 'Invalid mode "yaml". Valid values: text, json, rpc' },
			]);
		});
	});

	describe("--name flag", () => {
		test("parses --name flag with value", () => {
			const result = parseArgs(["--name", "my-session"]);
			expect(result.name).toBe("my-session");
		});

		test("parses -n shorthand", () => {
			const result = parseArgs(["-n", "quick-session"]);
			expect(result.name).toBe("quick-session");
		});

		test("preserves empty values for main validation", () => {
			const result = parseArgs(["--name", ""]);
			expect(result.name).toBe("");
		});

		test("reports missing value", () => {
			const result = parseArgs(["--name"]);
			expect(result.diagnostics).toEqual([{ type: "error", message: "--name requires a value" }]);
		});

		test("works alongside other flags", () => {
			const result = parseArgs(["--name", "named-run", "--print", "--model", "gpt-4o", "hello"]);
			expect(result.name).toBe("named-run");
			expect(result.print).toBe(true);
			expect(result.model).toBe("gpt-4o");
			expect(result.messages).toEqual(["hello"]);
		});
	});

	describe("--no-session flag", () => {
		test("parses --no-session flag", () => {
			const result = parseArgs(["--no-session"]);
			expect(result.noSession).toBe(true);
		});
	});

	describe("--extension flag", () => {
		test("parses single --extension", () => {
			const result = parseArgs(["--extension", "./my-extension.ts"]);
			expect(result.extensions).toEqual(["./my-extension.ts"]);
		});

		test("parses -e shorthand", () => {
			const result = parseArgs(["-e", "./my-extension.ts"]);
			expect(result.extensions).toEqual(["./my-extension.ts"]);
		});

		test("parses multiple --extension flags", () => {
			const result = parseArgs(["--extension", "./ext1.ts", "-e", "./ext2.ts"]);
			expect(result.extensions).toEqual(["./ext1.ts", "./ext2.ts"]);
		});
	});

	describe("--no-extensions flag", () => {
		test("parses --no-extensions flag", () => {
			const result = parseArgs(["--no-extensions"]);
			expect(result.noExtensions).toBe(true);
		});

		test("parses --no-extensions with explicit -e flags", () => {
			const result = parseArgs(["--no-extensions", "-e", "foo.ts", "-e", "bar.ts"]);
			expect(result.noExtensions).toBe(true);
			expect(result.extensions).toEqual(["foo.ts", "bar.ts"]);
		});
	});

	describe("--no-builtin-extensions flag (#7448)", () => {
		test("parses --no-builtin-extensions apart from --no-extensions and --no-builtin-tools", () => {
			const result = parseArgs(["--no-builtin-extensions", "-e", "builtin:codemode"]);
			expect(result.noBuiltinExtensions).toBe(true);
			expect(result.noExtensions).toBeUndefined();
			expect(result.noBuiltinTools).toBeUndefined();
			expect(result.extensions).toEqual(["builtin:codemode"]);
		});
	});

	describe("--skill flag", () => {
		test("parses single --skill", () => {
			const result = parseArgs(["--skill", "./skill-dir"]);
			expect(result.skills).toEqual(["./skill-dir"]);
		});

		test("parses multiple --skill flags", () => {
			const result = parseArgs(["--skill", "./skill-a", "--skill", "./skill-b"]);
			expect(result.skills).toEqual(["./skill-a", "./skill-b"]);
		});
	});

	describe("--prompt-template flag", () => {
		test("parses single --prompt-template", () => {
			const result = parseArgs(["--prompt-template", "./prompts"]);
			expect(result.promptTemplates).toEqual(["./prompts"]);
		});

		test("parses multiple --prompt-template flags", () => {
			const result = parseArgs(["--prompt-template", "./one", "--prompt-template", "./two"]);
			expect(result.promptTemplates).toEqual(["./one", "./two"]);
		});
	});

	describe("--theme flag", () => {
		test("parses single --theme", () => {
			const result = parseArgs(["--theme", "./theme.json"]);
			expect(result.themes).toEqual(["./theme.json"]);
		});

		test("parses multiple --theme flags", () => {
			const result = parseArgs(["--theme", "./dark.json", "--theme", "./light.json"]);
			expect(result.themes).toEqual(["./dark.json", "./light.json"]);
		});
	});

	describe("--use-theme flag", () => {
		test("parses --use-theme", () => {
			const result = parseArgs(["--use-theme", "light"]);
			expect(result.useTheme).toBe("light");
			expect(result.diagnostics).toEqual([]);
		});

		test("parses a light/dark theme pair", () => {
			const result = parseArgs(["--use-theme", "catppuccin-latte/dark"]);
			expect(result.useTheme).toBe("catppuccin-latte/dark");
			expect(result.diagnostics).toEqual([]);
		});

		test("reports when the theme name value is missing", () => {
			const result = parseArgs(["--use-theme", "--print"]);
			expect(result.useTheme).toBeUndefined();
			expect(result.print).toBe(true);
			expect(result.diagnostics).toEqual([{ type: "error", message: "--use-theme requires a theme name" }]);
		});

		test("reports a value missing at the end of the arguments", () => {
			const result = parseArgs(["--use-theme"]);
			expect(result.useTheme).toBeUndefined();
			expect(result.diagnostics).toEqual([{ type: "error", message: "--use-theme requires a theme name" }]);
		});

		test("treats any dash-prefixed value as a flag rather than a theme name", () => {
			const result = parseArgs(["--use-theme", "-p"]);
			expect(result.useTheme).toBeUndefined();
			expect(result.print).toBe(true);
			expect(result.diagnostics).toEqual([{ type: "error", message: "--use-theme requires a theme name" }]);
		});
	});

	describe("--no-skills flag", () => {
		test("parses --no-skills flag", () => {
			const result = parseArgs(["--no-skills"]);
			expect(result.noSkills).toBe(true);
		});
	});

	describe("--no-prompt-templates flag", () => {
		test("parses --no-prompt-templates flag", () => {
			const result = parseArgs(["--no-prompt-templates"]);
			expect(result.noPromptTemplates).toBe(true);
		});
	});

	describe("--no-themes flag", () => {
		test("parses --no-themes flag", () => {
			const result = parseArgs(["--no-themes"]);
			expect(result.noThemes).toBe(true);
		});
	});

	describe("--no-context-files flag", () => {
		test("parses --no-context-files flag", () => {
			const result = parseArgs(["--no-context-files"]);
			expect(result.noContextFiles).toBe(true);
		});

		test("parses -nc shorthand", () => {
			const result = parseArgs(["-nc"]);
			expect(result.noContextFiles).toBe(true);
		});
	});

	describe("project approval flags", () => {
		test("parses --approve", () => {
			const result = parseArgs(["--approve"]);
			expect(result.projectTrustOverride).toBe(true);
		});

		test("parses -a shorthand", () => {
			const result = parseArgs(["-a"]);
			expect(result.projectTrustOverride).toBe(true);
		});

		test("parses --no-approve", () => {
			const result = parseArgs(["--no-approve"]);
			expect(result.projectTrustOverride).toBe(false);
		});

		test("parses -na shorthand", () => {
			const result = parseArgs(["-na"]);
			expect(result.projectTrustOverride).toBe(false);
		});
	});

	describe("--verbose flag", () => {
		test("parses --verbose flag", () => {
			const result = parseArgs(["--verbose"]);
			expect(result.verbose).toBe(true);
		});
	});

	describe("removed --tui-mode flag", () => {
		test.each(["regular", "fullscreen"])("treats %s as an unknown flag value", (mode) => {
			const result = parseArgs(["--tui-mode", mode]);
			expect(result.unknownFlags.get("tui-mode")).toBe(mode);
		});

		test("treats an invalid mode as an unknown flag value", () => {
			const result = parseArgs(["--tui-mode", "other"]);
			expect(result.unknownFlags.get("tui-mode")).toBe("other");
		});

		test("accepts no mode value", () => {
			const result = parseArgs(["--tui-mode"]);
			expect(result.unknownFlags.get("tui-mode")).toBe(true);
		});

		test("does not consume a following option", () => {
			const result = parseArgs(["--tui-mode", "--verbose"]);
			expect(result.unknownFlags.get("tui-mode")).toBe(true);
			expect(result.verbose).toBe(true);
		});

		test("continues treating the old --ui-mode flag as unknown", () => {
			const result = parseArgs(["--ui-mode", "fullscreen"]);
			expect(result.unknownFlags.get("ui-mode")).toBe("fullscreen");
		});
	});

	describe("--offline flag", () => {
		test("parses --offline flag", () => {
			const result = parseArgs(["--offline"]);
			expect(result.offline).toBe(true);
		});
	});

	describe("tool flags", () => {
		test("parses --no-tools flag", () => {
			const result = parseArgs(["--no-tools"]);
			expect(result.noTools).toBe(true);
		});

		test("parses -nt shorthand", () => {
			const result = parseArgs(["-nt"]);
			expect(result.noTools).toBe(true);
		});

		test("parses --no-builtin-tools flag", () => {
			const result = parseArgs(["--no-builtin-tools"]);
			expect(result.noBuiltinTools).toBe(true);
		});

		test("parses -nbt shorthand", () => {
			const result = parseArgs(["-nbt"]);
			expect(result.noBuiltinTools).toBe(true);
		});

		test("parses --tools flag", () => {
			const result = parseArgs(["--tools", "read,bash"]);
			expect(result.tools).toEqual(["read", "bash"]);
		});

		test("parses -t shorthand", () => {
			const result = parseArgs(["-t", "read,bash"]);
			expect(result.tools).toEqual(["read", "bash"]);
		});

		test("parses --exclude-tools flag", () => {
			const result = parseArgs(["--exclude-tools", "read,bash"]);
			expect(result.excludeTools).toEqual(["read", "bash"]);
		});

		test("parses -xt shorthand", () => {
			const result = parseArgs(["-xt", "read,bash"]);
			expect(result.excludeTools).toEqual(["read", "bash"]);
		});

		test("parses --no-tools with explicit --tools flags", () => {
			const result = parseArgs(["--no-tools", "--tools", "read,bash"]);
			expect(result.noTools).toBe(true);
			expect(result.tools).toEqual(["read", "bash"]);
		});

		test("parses --no-builtin-tools with explicit --tools flags", () => {
			const result = parseArgs(["--no-builtin-tools", "--tools", "read,bash"]);
			expect(result.noBuiltinTools).toBe(true);
			expect(result.tools).toEqual(["read", "bash"]);
		});
	});

	describe("messages and file args", () => {
		test("parses plain text messages", () => {
			const result = parseArgs(["hello", "world"]);
			expect(result.messages).toEqual(["hello", "world"]);
		});

		test("parses @file arguments", () => {
			const result = parseArgs(["@README.md", "@src/main.ts"]);
			expect(result.fileArgs).toEqual(["README.md", "src/main.ts"]);
		});

		test("parses mixed messages and file args", () => {
			const result = parseArgs(["@file.txt", "explain this", "@image.png"]);
			expect(result.fileArgs).toEqual(["file.txt", "image.png"]);
			expect(result.messages).toEqual(["explain this"]);
		});

		test("captures unknown long flags with string values", () => {
			const result = parseArgs(["--unknown-flag", "message"]);
			expect(result.messages).toEqual([]);
			expect(result.unknownFlags.get("unknown-flag")).toBe("message");
		});

		test("captures unknown boolean long flags", () => {
			const result = parseArgs(["--unknown-flag"]);
			expect(result.unknownFlags.get("unknown-flag")).toBe(true);
		});

		test("captures unknown long flags with equals syntax", () => {
			const result = parseArgs(["--unknown-flag=value"]);
			expect(result.unknownFlags.get("unknown-flag")).toBe("value");
		});
	});

	describe("complex combinations", () => {
		test("parses multiple flags together", () => {
			const result = parseArgs([
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet",
				"--print",
				"--thinking",
				"high",
				"@prompt.md",
				"Do the task",
			]);
			expect(result.provider).toBe("anthropic");
			expect(result.model).toBe("claude-sonnet");
			expect(result.print).toBe(true);
			expect(result.thinking).toBe("high");
			expect(result.fileArgs).toEqual(["prompt.md"]);
			expect(result.messages).toEqual(["Do the task"]);
		});
	});
});
