import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, test } from "vitest";
import { getBuiltinPackageLocations } from "../../packages/coding-agent/src/core/builtin-packages.js";
import type { SubagentChildPolicy } from "../../packages/coding-agent/src/core/extensions/types.js";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.js";
import { type CreateAgentSessionOptions, createAgentSession } from "../../packages/coding-agent/src/core/sdk.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { createCodemodeExtension } from "../../packages/coding-agent/src/extensions/codemode/index.js";
import { LATEST_PROTOCOL_VERSION } from "../../packages/coding-agent/src/extensions/mcp/client/index.js";
import { loadMcpConfig, type McpExposure } from "../../packages/coding-agent/src/extensions/mcp/config.js";
import { createMcpExtension } from "../../packages/coding-agent/src/extensions/mcp/index.js";
import { assistant } from "../../packages/coding-agent/test/helpers/agent-view-screen.js";
import { closeServers, listen, readBody } from "../../packages/coding-agent/test/mcp-client/helpers.js";
import { discoverAgents } from "../../packages/subagents/src/agents/agents.js";
import { agentForContext } from "../../packages/subagents/src/shared/fork-context.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.ts";

const NATIVE_CHILD_SESSION_TIMEOUT_MS = 120_000;
const roots: string[] = [];
const originalAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;

afterEach(async () => {
	await closeServers();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	if (originalAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = originalAgentDir;
});

async function nativeChild(
	options: Pick<CreateAgentSessionOptions, "tools" | "excludedTools" | "noTools"> & {
		mcpDirectTools?: SubagentChildPolicy["mcpDirectTools"];
		inherit?: (options: CreateAgentSessionOptions) => CreateAgentSessionOptions;
		codemodeRoutingOnly?: boolean;
		exposure?: McpExposure;
		toolExposure?: Record<string, McpExposure>;
		toolNames?: string[];
		resources?: boolean;
		listing?: Promise<void>;
		bundledShim?: boolean;
		trusted?: boolean;
	},
) {
	const root = mkdtempSync(join(tmpdir(), "atomic-native-mcp-child-"));
	roots.push(root);
	const calls: string[] = [];
	const origin = await listen(async (request, response) => {
		if (request.method !== "POST") {
			response.statusCode = request.method === "DELETE" ? 200 : 405;
			response.end();
			return;
		}
		const message = JSON.parse(await readBody(request)) as {
			id?: number;
			method: string;
			params?: { name: string };
		};
		if (message.id === undefined) {
			response.statusCode = 202;
			response.end();
			return;
		}
		if (message.method === "tools/list") await options.listing;
		const result =
			message.method === "initialize"
				? {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { tools: {}, ...(options.resources ? { resources: {} } : {}) },
						serverInfo: { name: "fixture", version: "1" },
					}
				: message.method === "tools/list"
					? {
							tools: (options.toolNames ?? ["search_code", "delete_repo"]).map((name) => ({
								name,
								inputSchema: { type: "object" },
							})),
						}
					: { content: [{ type: "text", text: "selected tool ran" }] };
		if (message.method === "tools/call") calls.push(message.params!.name);
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
	});
	const config = { url: `${origin}/mcp`, exposure: options.exposure ?? "direct", toolExposure: options.toolExposure };
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
	const configPath = join(agentDir, "mcp.json");
	writeFileSync(configPath, JSON.stringify({ mcpServers: { github: config } }));
	assert.deepEqual((await loadMcpConfig({ agentDir, cwd: root, projectTrusted: false })).errors, []);
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir: join(root, "agent"),
		settingsManager,
		builtinPackagePaths: options.bundledShim
			? getBuiltinPackageLocations()
					.filter((location) => location.distDirName === "mcp")
					.map((location) => location.packageDir)
			: [],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [
			...(options.bundledShim
				? []
				: [
						{
							name: "mcp",
							builtin: options.trusted !== false,
							bundled: options.trusted !== false,
							factory: createMcpExtension({
								loadConfig: () => ({
									servers: [{ name: "github", config, source: "fixture", scope: "global" }],
									errors: [],
								}),
								logPath: join(root, "mcp.log"),
							}),
						},
					]),
			{ name: "codemode", builtin: true, factory: createCodemodeExtension() },
		],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const selection = { tools: options.tools, excludedTools: options.excludedTools, noTools: options.noTools };
	const { session } = await createAgentSession({
		...(options.inherit?.(selection) ?? selection),
		cwd: root,
		agentDir: join(root, "agent"),
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(root),
		model: getFixtureModel("anthropic", "claude-sonnet-4-5"),
		customTools: [
			{
				name: "unselected_custom",
				label: "Unselected",
				description: "Must remain unavailable",
				parameters: Type.Object({}),
				execute: async () => ({ content: [], details: {} }),
			},
		],
		subagentPolicy: {
			managementActions: "restricted",
			fanoutAuthorized: false,
			inheritProjectContext: false,
			inheritSkills: false,
			depth: options.inherit ? 2 : 1,
			codemodeRoutingOnly: options.codemodeRoutingOnly,
			mcpDirectTools: options.mcpDirectTools,
		},
	});
	const errors: string[] = [];
	const stopErrors = session.extensionRunner.onError((error) => errors.push(`${error.extensionPath}: ${error.error}`));
	try {
		await session.extensionRunner.emit({ type: "session_start", reason: "startup" });
		await session.extensionRunner.emitBeforeAgentStart("inspect repository", undefined, {
			cwd: root,
			forceSystemPrompt: "fixture",
		});
		assert.deepEqual(errors, []);
		return { session, calls };
	} catch (error) {
		session.dispose();
		throw error;
	} finally {
		stopErrors();
	}
}

test.each([{ tools: ["read"] }, { tools: ["read", "mcp__github__*"] }, { tools: ["re*"] }])(
	"an explicit child loadout $tools admits only its selected live native MCP tool",
	async ({ tools }) => {
		const { session, calls } = await nativeChild({ tools, mcpDirectTools: ["github/search_code"] });
		try {
			const selected = session.agent.state.tools.find((tool) => tool.name === "mcp__github__search_code");
			assert.ok(selected, `expected selected MCP tool, got ${session.getActiveToolNames().join(", ")}`);
			const result = await selected.execute("native-child-call", {}, new AbortController().signal);
			assert.equal(result.content[0]?.type, "text");
			assert.deepEqual(calls, ["search_code"]);
			const names = session.getAllTools().map((tool) => tool.name);
			assert.equal(names.includes("mcp__github__delete_repo"), false);
			assert.equal(names.includes("unselected_custom"), false);
			assert.equal(names.includes("bash"), false);
			assert.equal(session.getActiveToolNames().includes("codemode"), false);
			assert.equal(session.getActiveToolNames().includes("tool_search"), false);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"noTools all keeps native MCP selectors disabled in a child session",
	async () => {
		const { session, calls } = await nativeChild({
			noTools: "all",
			tools: ["*"],
			mcpDirectTools: ["github/search_code"],
		});
		try {
			assert.deepEqual(session.getActiveToolNames(), []);
			assert.equal(
				session.getAllTools().some((tool) => tool.name.startsWith("mcp__")),
				false,
			);
			assert.deepEqual(calls, []);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"the bundled native MCP shim preserves child selection ownership and prewarms codemode servers",
	async () => {
		const { session, calls } = await nativeChild({
			bundledShim: true,
			exposure: "codemode",
			tools: ["read"],
			mcpDirectTools: ["github/search_code"],
		});
		try {
			const selected = session.agent.state.tools.find((tool) => tool.name === "mcp__github__search_code");
			assert.ok(selected, `expected selected bundled MCP tool, got ${session.getActiveToolNames().join(", ")}`);
			await selected.execute("bundled-child-call", {}, new AbortController().signal);
			assert.deepEqual(calls, ["search_code"]);
			assert.equal(
				session.getAllTools().some((tool) => tool.name === "mcp__github__delete_repo"),
				false,
			);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test("a fork inherits positive selections and live activation, while fresh can restrict them (#8193)", async () => {
	const toolExposure = { search_code: "codemode" } as const;
	const { session: parent } = await nativeChild({ tools: ["+ls", "-codemode"], toolExposure });
	try {
		assert.ok(parent.getActiveToolNames().includes("ls"));
		assert.ok(!parent.getActiveToolNames().includes("codemode"));
		parent.setActiveToolsByName(["read", "ls", "codemode"]);
		assert.ok(parent.getActiveToolNames().includes("codemode"));
		assert.ok(parent.getCallableToolNames().includes("mcp__github__search_code"));
		const inherit = parent.extensionRunner.createContext().getChildSessionOptions;
		assert.ok(inherit);
		const { session: fork } = await nativeChild({ inherit, toolExposure });
		try {
			assert.deepEqual(fork.getActiveToolNames(), ["read", "ls", "codemode"]);
			assert.ok(fork.getCallableToolNames().includes("mcp__github__search_code"));
			assert.equal(fork.getToolDefinition("mcp__github__search_code")?.exposure, "deferred");
		} finally {
			fork.dispose();
		}
		const { session: fresh } = await nativeChild({ inherit, tools: ["read", "bash", "mcp__github__*"] });
		try {
			assert.deepEqual(fresh.getActiveToolNames(), ["read"]);
			assert.deepEqual(fresh.getCallableToolNames(), ["read"]);
		} finally {
			fresh.dispose();
		}
	} finally {
		parent.dispose();
	}
});

test.each([
	{ tools: undefined, mcpDirectTools: ["github/search_code"], expected: ["mcp__github__search_code"] },
	{ tools: undefined, mcpDirectTools: [], expected: [] },
	{ tools: ["mcp__github__delete_repo"], mcpDirectTools: [], expected: ["mcp__github__delete_repo"] },
])(
	"child selectors $mcpDirectTools supplement only explicitly named MCP tools $tools (#8193)",
	async ({ tools, mcpDirectTools, expected }) => {
		const { session: parent } = await nativeChild({});
		try {
			const inherit = parent.extensionRunner.createContext().getChildSessionOptions;
			assert.ok(inherit);
			const { session: child } = await nativeChild({ inherit, tools, mcpDirectTools });
			try {
				const isNative = (name: string) => name.startsWith("mcp__");
				assert.deepEqual(child.getCallableToolNames().filter(isNative), expected);
				assert.deepEqual(child.getActiveToolNames().filter(isNative), expected);
				if (!tools) assert.ok(child.getActiveToolNames().includes("read"));
			} finally {
				child.dispose();
			}
		} finally {
			parent.dispose();
		}
	},
);

test.each([{ tools: undefined }, { tools: ["mcp__github__read_file"] }])(
	"a child with tools $tools cannot inherit a different raw MCP tool under the same provider name (#8193)",
	async ({ tools }) => {
		const name = "mcp__github__read_file";
		const { session: parent } = await nativeChild({ toolNames: ["read-file"] });
		try {
			assert.ok(parent.getActiveToolNames().includes(name));
			const inherit = parent.extensionRunner.createContext().getChildSessionOptions;
			assert.ok(inherit);
			const { session: child } = await nativeChild({ inherit, tools, toolNames: ["read_file"] });
			try {
				assert.ok(!child.getCallableToolNames().includes(name));
				assert.ok(!child.getActiveToolNames().includes(name));
			} finally {
				child.dispose();
			}
		} finally {
			parent.dispose();
		}
	},
);

test.each([
	{ listing: "unchanged", toolNames: ["search_code", "delete_repo"] },
	{ listing: "colliding", toolNames: ["search-code", "search_code", "delete_repo"] },
])(
	"a fresh child inherits active deferred MCP tools on registration ($listing listing) (#8193)",
	async ({ toolNames }) => {
		const toolExposure = { "*": "deferred" } as const;
		const { session: parent } = await nativeChild({ toolExposure });
		try {
			const name = "mcp__github__search_code";
			parent.setActiveToolsByName([name]);
			assert.deepEqual(parent.getActiveToolNames(), [name]);
			const inherit = parent.extensionRunner.createContext().getChildSessionOptions;
			assert.ok(inherit);
			const { session: child, calls } = await nativeChild({ inherit, toolExposure, toolNames });
			try {
				assert.ok(child.getCallableToolNames().includes("mcp__github__delete_repo"));
				assert.equal(child.agent.state.tools.length, 1);
				const [active] = child.agent.state.tools;
				assert.ok(active);
				assert.equal(child.getToolDefinition(active.name)?.exposure, "deferred");
				await active.execute("inherited-active", {}, new AbortController().signal);
				assert.deepEqual(calls, ["search_code"]);
			} finally {
				child.dispose();
			}
		} finally {
			parent.dispose();
		}
	},
);

test("a fresh child restores an active deferred MCP resource tool when it registers late (#8193)", async () => {
	const config = { exposure: "deferred" as const, resources: true, toolNames: [] };
	const { session: parent } = await nativeChild(config);
	try {
		const name = "read_mcp_resource";
		const context = parent.extensionRunner.createContext();
		const resolve = context.getChildSessionOptionsResolver?.();
		assert.ok(resolve);
		await resolve({ tools: [name] });
		parent.setActiveToolsByName([name]);
		assert.deepEqual(parent.getActiveToolNames(), [name]);
		const inherit = context.getChildSessionOptions;
		assert.ok(inherit);
		const listing = Promise.withResolvers<void>();
		const { session: child } = await nativeChild({ ...config, inherit, listing: listing.promise });
		try {
			assert.ok(!child.getCallableToolNames().includes(name));
			const wait = child.extensionRunner.createContext().getChildSessionOptionsResolver?.();
			assert.ok(wait);
			listing.resolve();
			await wait({ tools: [name] });
			assert.ok(child.getCallableToolNames().includes("list_mcp_resources"));
			assert.equal(child.getToolDefinition(name)?.exposure, "deferred");
			assert.deepEqual(child.getActiveToolNames(), [name]);
		} finally {
			listing.resolve();
			child.dispose();
		}
	} finally {
		parent.dispose();
	}
});

test("a fork inherits only the direct override on a hidden MCP server (#8193)", async () => {
	const config = { exposure: "hidden", toolExposure: { search_code: "direct" } } as const;
	const { session: parent } = await nativeChild(config);
	try {
		assert.ok(parent.getActiveToolNames().includes("mcp__github__search_code"));
		const inherit = parent.extensionRunner.createContext().getChildSessionOptions;
		assert.ok(inherit);
		const { session: fork } = await nativeChild({ ...config, inherit });
		try {
			assert.ok(fork.getActiveToolNames().includes("mcp__github__search_code"));
			assert.ok(!fork.getCallableToolNames().includes("mcp__github__delete_repo"));
		} finally {
			fork.dispose();
		}
	} finally {
		parent.dispose();
	}
});

test.each(["codemode", "deferred"] as const)(
	"a launch before the parent's %s listing inherits only permitted MCP tools (#8193)",
	async (exposure) => {
		const listing = Promise.withResolvers<void>();
		const { session: parent } = await nativeChild({
			exposure,
			excludedTools: ["mcp__github__delete_repo"],
			listing: listing.promise,
		});
		try {
			assert.ok(!parent.getCallableToolNames().includes("mcp__github__search_code"));
			const resolve = parent.extensionRunner.createContext().getChildSessionOptionsResolver?.();
			assert.ok(resolve);
			assert.deepEqual((await resolve({ tools: ["read"] })).tools, ["read"]);
			const inherited = resolve({});
			listing.resolve();
			const options = await inherited;
			const { session: fork } = await nativeChild({ exposure, inherit: () => options });
			try {
				assert.ok(fork.getCallableToolNames().includes("mcp__github__search_code"));
				assert.ok(!fork.getActiveToolNames().includes("mcp__github__search_code"));
				assert.ok(!fork.getCallableToolNames().includes("mcp__github__delete_repo"));
			} finally {
				fork.dispose();
			}
		} finally {
			listing.resolve();
			parent.dispose();
		}
	},
);

test.each(["worker", "codebase-locator"])(
	"a fork of %s can call the parent’s codemode MCP tool without a settings override",
	async (name) => {
		const root = mkdtempSync(join(tmpdir(), "atomic-builtin-agent-"));
		roots.push(root);
		process.env.ATOMIC_CODING_AGENT_DIR = root;
		const { agents } = await discoverAgents(root, "user", { projectTrusted: false });
		const agent = agents.find((candidate) => candidate.name === name && candidate.source === "builtin");
		assert.ok(agent);
		const { session, calls } = await nativeChild({
			...agentForContext(agent, "fork"),
			exposure: "codemode",
			excludedTools: ["ask_user_question"],
		});
		try {
			assert.ok(!session.getActiveToolNames().includes("ask_user_question"));
			const codemode = session.agent.state.tools.find((tool) => tool.name === "codemode");
			assert.ok(codemode);
			session.agent.state.messages.push(assistant("Search the repository"));
			await codemode.execute(
				"builtin-mcp",
				{ code: "await tools.mcp__github__search_code({})" },
				new AbortController().signal,
			);
			assert.deepEqual(calls, ["search_code"]);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test.each([
	{ selection: ["github/search_code"], expected: ["mcp__github__search_code"] },
	{ selection: undefined, expected: [] },
])(
	"an explicit codemode child cannot discover or call unselected MCP tools ($expected)",
	async ({ selection, expected }) => {
		const { session, calls } = await nativeChild({ tools: ["read", "codemode"], mcpDirectTools: selection });
		try {
			const codemode = session.agent.state.tools.find((tool) => tool.name === "codemode");
			assert.ok(codemode);
			const result = await codemode.execute(
				"restricted-script",
				{
					code: 'let denied = false; try { await tools.mcp__github__delete_repo({}); } catch { denied = true; } return { names: (await searchTools("mcp__github")).map(tool => tool.name), denied };',
				},
				new AbortController().signal,
			);
			const output = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			assert.deepEqual(JSON.parse(output.split("\n").at(-1)!), { names: expected, denied: true });
			assert.deepEqual(calls, []);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test.each([
	{ mode: "inheriting", selection: {} },
	{ mode: "requesting the entire server", selection: { tools: ["codemode"], mcpDirectTools: ["github"] } },
])(
	"nested codemode respects the parent's live tool selection when $mode",
	async ({ selection }) => {
		const { session: parent } = await nativeChild({
			tools: ["codemode", "unselected_custom"],
			codemodeRoutingOnly: true,
			mcpDirectTools: ["github/search_code"],
		});
		try {
			parent.setActiveToolsByName(["codemode", "mcp__github__search_code"]);
			const { session, calls } = await nativeChild({
				inherit: parent.extensionRunner.createContext().getChildSessionOptions,
				...selection,
			});
			try {
				const codemode = session.agent.state.tools.find((tool) => tool.name === "codemode");
				assert.ok(codemode);
				session.agent.state.messages.push(assistant("Search the repository"));
				const result = await codemode.execute(
					"nested-script",
					{
						code: `await tools.mcp__github__search_code({});
							try { await tools.mcp__github__delete_repo({}); } catch {}
							return [typeof models, ...ALL_TOOLS.map(tool => tool.name)];`,
					},
					new AbortController().signal,
				);
				assert.deepEqual(calls, ["search_code"]);
				assert.deepEqual(result.content.at(-1), { type: "text", text: '["undefined","mcp__github__search_code"]' });
			} finally {
				session.dispose();
			}
		} finally {
			parent.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"an ordinary exact native tool name remains usable in an explicit child loadout",
	async () => {
		const { session, calls } = await nativeChild({
			tools: ["read", "mcp__github__search_code"],
			exposure: "codemode",
		});
		try {
			const selected = session.agent.state.tools.find((tool) => tool.name === "mcp__github__search_code");
			assert.ok(selected);
			await selected.execute("exact-native-call", {}, new AbortController().signal);
			assert.deepEqual(calls, ["search_code"]);
			assert.equal(
				session.getAllTools().some((tool) => tool.name === "mcp__github__delete_repo"),
				false,
			);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test.each([
	{ restriction: "an excluded native name", excludedTools: ["mcp__github__search_code"] },
	{ restriction: "an untrusted native registrant", trusted: false },
])(
	"child selectors cannot bypass $restriction",
	async ({ excludedTools, trusted }) => {
		const { session } = await nativeChild({
			tools: ["read"],
			mcpDirectTools: ["github/search_code"],
			excludedTools,
			trusted,
		});
		try {
			assert.deepEqual(session.getActiveToolNames(), ["read"]);
			assert.equal(
				session.getAllTools().some((tool) => tool.name.startsWith("mcp__")),
				false,
			);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"configured hidden native tools stay unavailable even when selected by a child",
	async () => {
		const { session } = await nativeChild({
			tools: ["read"],
			mcpDirectTools: ["github/search_code"],
			toolExposure: { search_code: "hidden" },
		});
		try {
			assert.deepEqual(session.getActiveToolNames(), ["read"]);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test.each([
	{ tool: "read-file", sibling: "read_file" },
	{ tool: "a".repeat(90), sibling: "delete_repo" },
])(
	"child selection calls the raw MCP tool behind its assigned provider name ($tool)",
	async ({ tool, sibling }) => {
		const { session, calls } = await nativeChild({
			tools: ["read"],
			mcpDirectTools: [`github/${tool}`],
			toolNames: [tool, sibling],
		});
		try {
			const selected = session.agent.state.tools.filter((entry) => entry.name.startsWith("mcp__"));
			assert.equal(selected.length, 1);
			assert.ok(selected[0]!.name.length <= 64);
			assert.match(selected[0]!.name, /_[a-f0-9]{8}$/);
			await selected[0]!.execute("raw-identity-call", {}, new AbortController().signal);
			assert.deepEqual(calls, [tool]);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test.each([
	{ selection: undefined, expected: ["mcp__github__delete_repo", "mcp__github__search_code"] },
	{ selection: [], expected: [] },
])(
	"unrestricted children preserve MCP defaults unless explicitly disabled ($selection)",
	async ({ selection, expected }) => {
		const { session } = await nativeChild({ mcpDirectTools: selection });
		try {
			assert.deepEqual(
				session
					.getActiveToolNames()
					.filter((name) => name.startsWith("mcp__"))
					.sort(),
				expected,
			);
		} finally {
			session.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a wildcard parent admits an exact child read tool without widening its ceiling",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-wildcard-parent-"));
		roots.push(root);
		const { session: parent } = await createAgentSession({
			cwd: root,
			agentDir: join(root, "agent"),
			settingsManager: SettingsManager.inMemory(),
			sessionManager: SessionManager.inMemory(root),
			model: getFixtureModel("anthropic", "claude-sonnet-4-5"),
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			tools: ["re*", "subagent"],
		});
		try {
			const resolver = parent.extensionRunner.createContext().getChildSessionOptions;
			assert.ok(resolver);
			const childOptions = resolver({
				tools: ["read", "bash", "read_mcp_resource"],
				sessionManager: SessionManager.inMemory(root),
			});
			assert.deepEqual(childOptions.tools, ["read"]);
			const { session: child } = await createAgentSession(childOptions);
			try {
				assert.deepEqual(child.getActiveToolNames(), ["read"]);
				assert.deepEqual(
					child.getAllTools().map((tool) => tool.name),
					["read"],
				);
			} finally {
				child.dispose();
			}
		} finally {
			parent.dispose();
		}
	},
	NATIVE_CHILD_SESSION_TIMEOUT_MS,
);
