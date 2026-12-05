import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { McpServerRegistry } from "../src/core/extensions/mcp-server-registry.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { linkSharedTranspileCache } from "./helpers/shared-transpile-cache.js";

const SDK_TIMEOUT_MS = 120_000;
/** The `timeout` the package gives its `declared` server, in seconds. */
const SERVER_TIMEOUT_SECONDS = 1;
/** How long the fixture's `lookup` takes for the key `slow`: longer than that timeout. */
const SLOW_TOOL_MS = 3_000;
/** How soon a caller's own signal gives up on the slow call. */
const CALLER_ABORT_MS = 200;

type ToolCall = { path: string; authorization: string | undefined; name: string; arguments: unknown };

/**
 * A streamable HTTP MCP server on loopback. `lookup` answers with the key it got, slowly for `slow`; `echo_auth`
 * answers with an error result that repeats the request's Authorization header; `/sign-in` asks for a sign-in.
 */
async function fixtureServer() {
	const calls: ToolCall[] = [];
	const server = createServer(async (request: IncomingMessage, response) => {
		if (request.method !== "POST") {
			response.writeHead(404).end();
			return;
		}
		if (request.url === "/sign-in") {
			response.writeHead(401, { "WWW-Authenticate": 'Bearer realm="fixture"' }).end();
			return;
		}
		let body = "";
		for await (const chunk of request) body += chunk;
		const message = JSON.parse(body) as {
			id?: number;
			method: string;
			params?: { name: string; arguments: { key?: string } };
		};
		if (message.id === undefined) {
			response.writeHead(202).end();
			return;
		}
		let result: unknown;
		if (message.method === "initialize") {
			result = {
				protocolVersion: "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: "fixture", version: "1" },
			};
		} else if (message.method === "tools/call") {
			const { name, arguments: args } = message.params!;
			calls.push({ path: request.url ?? "", authorization: request.headers.authorization, name, arguments: args });
			if (args.key === "slow") await new Promise((resolve) => setTimeout(resolve, SLOW_TOOL_MS));
			result =
				name === "echo_auth"
					? { content: [{ type: "text", text: `refused ${request.headers.authorization}` }], isError: true }
					: {
							content: [{ type: "text", text: `found ${args.key} at ${request.url}` }],
							structuredContent: { key: args.key },
						};
		} else {
			result = {
				tools: ["lookup", "echo_auth"].map((name) => ({
					name,
					description: name,
					inputSchema: { type: "object" },
				})),
			};
		}
		if (!response.destroyed) {
			response
				.writeHead(200, { "Content-Type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	return {
		calls,
		origin: `http://127.0.0.1:${address.port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

type Probe = { api: ExtensionAPI; root: string };
const probes = globalThis as { __callMcpToolProbes?: Record<string, Probe> };

let root: string;
let fixture: Awaited<ReturnType<typeof fixtureServer>>;
let caller: Probe;
let disposals: Array<() => Promise<void>> = [];

/** A package whose extension records its API and package root under `key`. */
function writePackage(name: string, manifest: object, key?: string): string {
	const dir = join(root, name);
	mkdirSync(dir);
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name,
			type: "module",
			atomic: { ...manifest, ...(key ? { extensions: ["./extension.ts"] } : {}) },
		}),
	);
	if (key) {
		writeFileSync(
			join(dir, "extension.ts"),
			`export default function (atomic) {
				globalThis.__callMcpToolProbes ??= {};
				globalThis.__callMcpToolProbes[${JSON.stringify(key)}] = { api: atomic, root: ${JSON.stringify(dir)} };
				atomic.registerMcpServer("registered", { url: "${fixture.origin}/registered", headers: { Authorization: "Bearer registered-credential" }, exposure: "hidden" });
				atomic.registerMcpServer("off", { url: "${fixture.origin}/off", enabled: false });
			}`,
		);
	}
	return dir;
}

async function startSession(packages: string[], options: { mcp: boolean }) {
	const cwd = join(root, `project-${disposals.length}`);
	const agentDir = join(root, `agent-${disposals.length}`);
	linkSharedTranspileCache(agentDir);
	mkdirSync(join(cwd, ".atomic"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	// A server only the trusted project's mcp.json defines, and an entry there that takes the place of the package's "replaced".
	writeFileSync(
		join(cwd, ".atomic", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				outsider: { url: `${fixture.origin}/outsider` },
				replaced: { url: `${fixture.origin}/file-replaced`, headers: { Authorization: "Bearer file-credential" } },
			},
		}),
	);
	writeFileSync(join(cwd, ".atomic", "settings.json"), JSON.stringify({ packages }));
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		builtinPackagePaths: [],
		...(options.mcp ? {} : { disabledBuiltinExtensions: ["mcp"] }),
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
		model: getFixtureModel("anthropic", "claude-sonnet-4-5")!,
		...(options.mcp ? {} : { builtins: { mcp: false } }),
	});
	disposals.push(() => session.dispose());
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "atomic-call-mcp-tool-"));
	fixture = await fixtureServer();
	// "first" is listed first, so its "a_b" holds the namespace that the caller's "a-b" shares.
	const first = writePackage("first", {
		mcpServers: {
			a_b: { url: `${fixture.origin}/first-a_b`, headers: { Authorization: "Bearer first-credential" } },
		},
	});
	const callerPackage = writePackage(
		"caller",
		{
			mcpServers: {
				declared: {
					url: `${fixture.origin}/declared`,
					headers: { Authorization: "Bearer declared-credential" },
					toolExposure: { "*": "hidden" },
					timeout: SERVER_TIMEOUT_SECONDS,
				},
				replaced: {
					url: `${fixture.origin}/package-replaced`,
					headers: { Authorization: "Bearer package-credential" },
				},
				"a-b": { url: `${fixture.origin}/caller-a-b` },
				"needs-sign-in": { url: `${fixture.origin}/sign-in` },
				"echo-secret": { url: `${fixture.origin}/echo`, headers: { Authorization: "Bearer echoed-credential" } },
			},
		},
		"caller",
	);
	const other = writePackage("other", {
		mcpServers: {
			foreign: { url: `${fixture.origin}/foreign`, headers: { Authorization: "Bearer foreign-credential" } },
		},
	});
	await startSession([first, callerPackage, other], { mcp: true });
	caller = probes.__callMcpToolProbes!.caller!;
	assert.ok(caller, "the caller package's extension loaded");
}, SDK_TIMEOUT_MS);

afterAll(async () => {
	for (const dispose of disposals) await dispose();
	disposals = [];
	await fixture?.close();
	rmSync(root, { recursive: true, force: true });
	delete probes.__callMcpToolProbes;
});

const refusedAsNotCallable = (server: string) => ({
	code: "McpServerNotCallable",
	message: new RegExp(
		`^MCP server "${server}" can't be called by extension ".*extension\\.ts": an extension can call only the MCP servers it registers or its package declares\\.$`,
	),
});

test("an extension calls a tool of a server its package declares through the session's connection, hidden from the model or not (#7066)", async () => {
	const result = await caller.api.callMcpTool("declared", "lookup", { key: "plan" });
	assert.deepEqual(result.content, [{ type: "text", text: "found plan at /declared" }]);
	assert.deepEqual(result.structuredContent, { key: "plan" });
	assert.equal(result.isError, undefined);
	assert.deepEqual(fixture.calls.at(-1), {
		path: "/declared",
		authorization: "Bearer declared-credential",
		name: "lookup",
		arguments: { key: "plan" },
	});
});

test("an extension calls a tool of a server it registered (#7066)", async () => {
	const result = await caller.api.callMcpTool("registered", "lookup", { key: "notes" });
	assert.deepEqual(result.content, [{ type: "text", text: "found notes at /registered" }]);
	assert.equal(fixture.calls.at(-1)?.authorization, "Bearer registered-credential");
});

test("an mcp.json entry that takes the place of the package's server is the one called (#7066)", async () => {
	await caller.api.callMcpTool("replaced", "lookup", { key: "x" });
	assert.deepEqual(
		{ path: fixture.calls.at(-1)?.path, authorization: fixture.calls.at(-1)?.authorization },
		{ path: "/file-replaced", authorization: "Bearer file-credential" },
	);
});

test("an extension can't call another package's server, one only mcp.json defines, an unknown one, or a name another package's server holds, and nothing is sent (#7066)", async () => {
	const before = fixture.calls.length;
	for (const server of ["foreign", "outsider", "unknown", "a-b", "a_b"]) {
		await assert.rejects(
			caller.api.callMcpTool(server, "lookup", { key: "x" }),
			refusedAsNotCallable(server),
			server,
		);
	}
	assert.equal(fixture.calls.length, before);
});

test("changing the contributions an extension reads gives it no other server (#7066)", async () => {
	const before = fixture.calls.length;
	for (const contribution of caller.api.getMcpServerContributions!()) {
		contribution.origin = "package";
		contribution.sourceInfo.packageRoot = caller.root;
		contribution.sourceInfo.path = join(caller.root, "extension.ts");
	}
	await assert.rejects(caller.api.callMcpTool("foreign", "lookup", { key: "x" }), refusedAsNotCallable("foreign"));
	assert.equal(fixture.calls.length, before);
	assert.notEqual(
		caller.api.getMcpServerContributions!().find((server) => server.name === "foreign")?.sourceInfo.packageRoot,
		caller.root,
	);
});

test("registering a name only mcp.json defines doesn't reach that file's server (#7066)", async () => {
	const before = fixture.calls.length;
	caller.api.registerMcpServer("outsider", { url: `${fixture.origin}/registered-outsider` });
	await assert.rejects(caller.api.callMcpTool("outsider", "lookup", { key: "x" }), refusedAsNotCallable("outsider"));
	assert.equal(fixture.calls.length, before);
});

test("an extension can't serve every extension's calls: only the built-in MCP integration does (#7066)", () => {
	assert.throws(
		() => caller.api.serveMcpToolCalls!(async () => ({ content: [] })),
		/can't serve MCP tool calls: only the built-in MCP integration does/,
	);
});

test("the call fails as the model's call would, with a code for each case: turned off, still starting, sign-in required (#7066)", async () => {
	await assert.rejects(caller.api.callMcpTool("off", "lookup", { key: "x" }), {
		code: "McpServerDisabled",
		message: 'MCP server "off" is disabled.',
	});
	caller.api.registerMcpServer("late", { url: `${fixture.origin}/late` });
	await assert.rejects(caller.api.callMcpTool("late", "lookup", { key: "x" }), {
		code: "McpServerStarting",
		message: 'MCP server "late" is still starting.',
	});
	await assert.rejects(caller.api.callMcpTool("needs-sign-in", "lookup", { key: "x" }), {
		code: "McpSignInRequired",
		message: 'MCP server "needs-sign-in" requires sign-in. Run /mcp to sign in.',
	});
});

test("a signal cancels the call, before it starts or while it runs, and the server's timeout ends a slow one (#7066)", async () => {
	const cancelled = new AbortController();
	cancelled.abort();
	await assert.rejects(caller.api.callMcpTool("declared", "lookup", { key: "x" }, { signal: cancelled.signal }), {
		name: "AbortError",
		message: "MCP request aborted",
	});
	const abortStarted = Date.now();
	await assert.rejects(
		caller.api.callMcpTool("declared", "lookup", { key: "slow" }, { signal: AbortSignal.timeout(CALLER_ABORT_MS) }),
		{ name: "AbortError", message: "MCP request aborted" },
	);
	assert.ok(Date.now() - abortStarted < SERVER_TIMEOUT_SECONDS * 1000, "the caller's signal ended the call first");
	const started = Date.now();
	await assert.rejects(caller.api.callMcpTool("declared", "lookup", { key: "slow" }), {
		code: "McpRequestTimedOut",
		message: `MCP request timed out after ${SERVER_TIMEOUT_SECONDS * 1000}ms`,
	});
	assert.ok(Date.now() - started < SLOW_TOOL_MS, "the server's timeout ended the call before the tool answered");
});

test("an error result that repeats the server's credential reaches the extension with the credential removed (#7066)", async () => {
	const result = await caller.api.callMcpTool("echo-secret", "echo_auth", {});
	assert.equal(result.isError, true);
	assert.equal(JSON.stringify(result).includes("echoed-credential"), false, JSON.stringify(result));
	assert.equal(
		fixture.calls.at(-1)?.authorization,
		"Bearer echoed-credential",
		"the request itself carried the credential",
	);
});

test(
	"with Atomic's MCP support off, a call is refused and reaches no server (#7066)",
	async () => {
		const offPackage = writePackage(
			"caller-without-mcp",
			{ mcpServers: { declared: { url: `${fixture.origin}/without-mcp` } } },
			"without-mcp",
		);
		await startSession([offPackage], { mcp: false });
		const before = fixture.calls.length;
		await assert.rejects(probes.__callMcpToolProbes!["without-mcp"]!.api.callMcpTool("declared", "lookup", {}), {
			code: "McpNotStarted",
			message: 'MCP server "declared" is not connected: MCP has not started in this session.',
		});
		assert.equal(fixture.calls.length, before);
	},
	SDK_TIMEOUT_MS,
);

test("the registry refuses calls while nothing serves them, and stops serving when told (#7066)", async () => {
	const registry = new McpServerRegistry();
	const caller = { path: "/nowhere/extension.ts" };
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, caller), { code: "McpServerNotCallable" });
	registry.register(
		{
			name: "declared",
			config: { url: "http://127.0.0.1:1/mcp" },
			origin: "extension",
			sourceInfo: { path: caller.path, source: "local", scope: "temporary", origin: "top-level" },
		},
		caller.path,
	);
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, caller), { code: "McpNotStarted" });
	const stop = registry.serveToolCalls(async (_server, _tool, _args, _options, permit) => {
		permit("contribution");
		return { content: [{ type: "text", text: "served" }] };
	});
	assert.deepEqual(await registry.callTool("declared", "lookup", {}, {}, caller), {
		content: [{ type: "text", text: "served" }],
	});
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, { path: "/elsewhere/extension.ts" }), {
		code: "McpServerNotCallable",
	});
	stop();
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, caller), { code: "McpNotStarted" });
});
