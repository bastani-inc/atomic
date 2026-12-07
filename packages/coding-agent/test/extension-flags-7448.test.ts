import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, test } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import type { CreateAgentSessionOptions } from "../src/core/sdk-types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { ToolStatusReport } from "../src/core/tool-status.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { bunExecutable, cliPath, removeTempDirs, runCliProcess } from "./cli-test-helpers.ts";
import { linkSharedTranspileCache } from "./helpers/shared-transpile-cache.ts";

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

async function toolReport(args: readonly string[]): Promise<ToolStatusReport> {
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
		return await client.getTools();
	} finally {
		await client.stop();
	}
}

async function registeredTools(args: readonly string[]): Promise<Set<string>> {
	return new Set((await toolReport(args)).tools.map((tool) => tool.name));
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
			const report = await toolReport(["--no-builtin-extensions"]);
			assertLoaded(new Set(report.tools.map((tool) => tool.name)), [...CORE, ...MANDATORY, ...DISCOVERED]);
			assert.equal(report.tools.find((tool) => tool.name === "intercom")?.source, 'bundled package "intercom"');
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
		"an unknown built-in name ends an RPC run with exit code 1 and lists the names -e builtin: takes",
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

test(
	"tools from bundled packages Atomic adds to a supplied loader name their package, not 'local' (#7448)",
	async () => {
		const source = await sdkToolSources({});
		assert.equal(source("subagent"), 'bundled package "subagents"');
		assert.equal(source("web_search"), 'bundled package "web-access"');
		assert.equal(source("intercom"), 'bundled package "intercom"');
	},
	CASE_TIMEOUT_MS,
);

test(
	"createAgentSession's builtins, not a supplied loader's noBuiltinExtensions, chooses the shipped packages it adds (#7448)",
	async () => {
		const added = await sdkToolSources({ noBuiltinExtensions: true });
		assert.equal(added("subagent"), 'bundled package "subagents"');
		assert.equal(added("web_search"), 'bundled package "web-access"');
		assert.equal(added("intercom"), 'bundled package "intercom"');
		assert.equal(added("codemode"), undefined);
		const leftOut = await sdkToolSources({ noBuiltinExtensions: true }, { subagents: false, "web-access": false });
		assert.equal(leftOut("subagent"), undefined);
		assert.equal(leftOut("web_search"), undefined);
		assert.equal(leftOut("intercom"), 'bundled package "intercom"');
	},
	CASE_TIMEOUT_MS,
);

/** The `/tools` source of each tool of a session `createAgentSession` opens on a loader with `options`. */
async function sdkToolSources(
	options: { noBuiltinExtensions?: boolean; additionalExtensionPaths?: string[] },
	builtins?: CreateAgentSessionOptions["builtins"],
): Promise<(name: string) => string | undefined> {
	const sessionAgentDir = join(cwd, "..", "sdk-agent");
	mkdirSync(sessionAgentDir, { recursive: true });
	linkSharedTranspileCache(sessionAgentDir);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: sessionAgentDir,
		settingsManager: SettingsManager.inMemory(),
		...options,
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: sessionAgentDir,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
		...(builtins ? { builtins } : {}),
	});
	try {
		const sources = new Map(session.getToolStatus().tools.map((tool) => [tool.name, tool.source]));
		return (name) => sources.get(name);
	} finally {
		await session.dispose();
	}
}
