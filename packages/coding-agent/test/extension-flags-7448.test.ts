import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, test } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { bunExecutable, cliPath, removeTempDirs, runCliProcess } from "./cli-test-helpers.ts";

const CLI_BOOT_TIMEOUT_MS = 120_000;
const CASE_TIMEOUT_MS = CLI_BOOT_TIMEOUT_MS + 30_000;

/** Tools that tell each resource kind apart: a core tool, Intercom, Atomic's built-ins and one discovered extension. */
const CORE = ["search"];
const MANDATORY = ["intercom"];
const INLINE_BUILTINS = ["codemode", "tool_search"];
const SUBAGENTS = ["subagent"];
const WEB_ACCESS = ["web_search", "fetch_content", "code_search", "get_search_content"];
const DISCOVERED = ["probe_tool"];
const WATCHED = [...CORE, ...MANDATORY, ...INLINE_BUILTINS, ...SUBAGENTS, ...WEB_ACCESS, ...DISCOVERED];
const ALL_BUILTINS = [...INLINE_BUILTINS, ...SUBAGENTS, ...WEB_ACCESS];

const tempDirs: string[] = [];
let cwd = "";
let agentDir = "";

beforeAll(() => {
	const root = mkdtempSync(join(tmpdir(), "atomic-extension-flags-"));
	tempDirs.push(root);
	cwd = join(root, "project");
	agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentDir, "extensions", "probe.ts"),
		`import type { ExtensionAPI } from "@bastani/atomic";
import { Type } from "@sinclair/typebox";

export default function probe(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "probe_tool",
		label: "Probe",
		description: "A tool from a discovered user extension",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
	});
}
`,
	);
});
afterAll(() => removeTempDirs(tempDirs));

function environment(): Record<string, string> {
	return { ATOMIC_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: "", ATOMIC_OFFLINE: "1" };
}

/** The `--mode rpc` arguments every case shares: no session file, no MCP servers, no skills or context files. */
const COMMON_ARGS = ["--no-session", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files"];

async function registeredTools(args: readonly string[]): Promise<Set<string>> {
	const client = new RpcClient({
		cliPath,
		cwd,
		runtimeExecutable: bunExecutable(),
		env: environment(),
		args: [...COMMON_ARGS, "--tools", WATCHED.join(","), ...args],
		requestTimeoutMs: CLI_BOOT_TIMEOUT_MS,
	});
	try {
		await client.start();
		const report = await client.getTools();
		return new Set(report.tools.map((tool) => tool.name));
	} finally {
		await client.stop();
	}
}

function assertLoaded(registered: Set<string>, expected: readonly string[]): void {
	assert.deepEqual(
		WATCHED.filter((name) => registered.has(name)),
		WATCHED.filter((name) => expected.includes(name)),
	);
}

describe("--no-extensions and --no-builtin-extensions select different resources (#7448)", () => {
	test(
		"a plain run loads core tools, Intercom, every built-in and discovered extensions",
		async () => {
			assertLoaded(await registeredTools([]), WATCHED);
		},
		CASE_TIMEOUT_MS,
	);

	test(
		"--no-extensions drops discovered extensions and keeps Atomic's built-ins",
		async () => {
			assertLoaded(await registeredTools(["--no-extensions"]), [...CORE, ...MANDATORY, ...ALL_BUILTINS]);
		},
		CASE_TIMEOUT_MS,
	);

	test(
		"--no-builtin-extensions drops optional built-ins and keeps discovered extensions and Intercom",
		async () => {
			assertLoaded(await registeredTools(["--no-builtin-extensions"]), [...CORE, ...MANDATORY, ...DISCOVERED]);
		},
		CASE_TIMEOUT_MS,
	);

	test(
		"both flags keep only core tools and Intercom",
		async () => {
			assertLoaded(await registeredTools(["--no-extensions", "--no-builtin-extensions"]), [...CORE, ...MANDATORY]);
		},
		CASE_TIMEOUT_MS,
	);

	test(
		"-e builtin:<name> loads a bundled package or an inline built-in under --no-builtin-extensions",
		async () => {
			assertLoaded(
				await registeredTools([
					"--no-extensions",
					"--no-builtin-extensions",
					"-e",
					"builtin:subagents",
					"-e",
					"builtin:web-access",
					"-e",
					"builtin:codemode",
					"-e",
					"builtin:intercom",
				]),
				[...CORE, ...MANDATORY, "codemode", ...SUBAGENTS, ...WEB_ACCESS],
			);
		},
		CASE_TIMEOUT_MS,
	);

	test(
		"-e builtin:<package> without either flag loads the package once",
		async () => {
			assertLoaded(await registeredTools(["-e", "builtin:subagents", "-e", "builtin:web-access"]), WATCHED);
		},
		CASE_TIMEOUT_MS,
	);

	test(
		"an unknown built-in name fails startup and lists the names -e builtin: takes",
		async () => {
			const result = await runCliProcess(["--mode", "rpc", ...COMMON_ARGS, "-e", "builtin:web-acess"], {
				cwd,
				env: { ...process.env, ...environment() },
				timeoutMs: CLI_BOOT_TIMEOUT_MS,
			});
			assert.equal(result.timedOut, false);
			assert.equal(result.code, 1);
			assert.match(result.stderr, /Unknown built-in extension: builtin:web-acess/);
			assert.match(
				result.stderr,
				/Built-in extensions: codemode, intercom, llama\.cpp, mcp, subagents, tool-search, web-access/,
			);
		},
		CASE_TIMEOUT_MS,
	);
});
