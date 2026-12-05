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

type ToolCall = { path: string; authorization: string | undefined; name: string; arguments: unknown };

/** A streamable HTTP MCP server on loopback with one tool, `lookup`, that answers slowly when asked for `slow`. */
async function fixtureServer() {
	const calls: ToolCall[] = [];
	const server = createServer(async (request: IncomingMessage, response) => {
		if (request.method !== "POST") {
			response.writeHead(405).end();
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
		if (message.method === "tools/call") {
			calls.push({
				path: request.url ?? "",
				authorization: request.headers.authorization,
				name: message.params!.name,
				arguments: message.params!.arguments,
			});
			if (message.params!.arguments.key === "slow") await new Promise((resolve) => setTimeout(resolve, 3_000));
		}
		const result =
			message.method === "initialize"
				? {
						protocolVersion: "2024-11-05",
						capabilities: { tools: {} },
						serverInfo: { name: "fixture", version: "1" },
					}
				: message.method === "tools/call"
					? {
							content: [{ type: "text", text: `found ${message.params!.arguments.key} at ${request.url}` }],
							structuredContent: { key: message.params!.arguments.key },
						}
					: { tools: [{ name: "lookup", description: "Look a key up", inputSchema: { type: "object" } }] };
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

let root: string;
let fixture: Awaited<ReturnType<typeof fixtureServer>>;
let api: ExtensionAPI;
let dispose: () => Promise<void>;

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "atomic-call-mcp-tool-"));
	fixture = await fixtureServer();
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	linkSharedTranspileCache(agentDir);
	mkdirSync(join(cwd, ".atomic"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const writePackage = (name: string, manifest: object, extension?: string) => {
		const dir = join(root, name);
		mkdirSync(dir);
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name, type: "module", atomic: manifest }));
		if (extension) writeFileSync(join(dir, "extension.ts"), extension);
		return dir;
	};
	const caller = writePackage(
		"caller",
		{
			extensions: ["./extension.ts"],
			mcpServers: {
				declared: {
					url: `${fixture.origin}/declared`,
					headers: { Authorization: "Bearer declared-credential" },
					toolExposure: { "*": "hidden" },
					timeout: 1,
				},
				replaced: {
					url: `${fixture.origin}/package-replaced`,
					headers: { Authorization: "Bearer package-credential" },
				},
			},
		},
		`export default function (atomic) {
			globalThis.__callMcpToolApi = atomic;
			atomic.registerMcpServer("registered", { url: "${fixture.origin}/registered", headers: { Authorization: "Bearer registered-credential" }, exposure: "hidden" });
			atomic.registerMcpServer("off", { url: "${fixture.origin}/off", enabled: false });
		}`,
	);
	const other = writePackage("other", {
		mcpServers: {
			foreign: { url: `${fixture.origin}/foreign`, headers: { Authorization: "Bearer foreign-credential" } },
		},
	});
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
	writeFileSync(join(cwd, ".atomic", "settings.json"), JSON.stringify({ packages: [caller, other] }));
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, builtinPackagePaths: [] });
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
		model: getFixtureModel("anthropic", "claude-sonnet-4-5")!,
	});
	dispose = () => session.dispose();
	api = (globalThis as { __callMcpToolApi?: ExtensionAPI }).__callMcpToolApi!;
	assert.ok(api, "the package's extension loaded");
}, SDK_TIMEOUT_MS);

afterAll(async () => {
	await dispose?.();
	await fixture?.close();
	rmSync(root, { recursive: true, force: true });
	delete (globalThis as { __callMcpToolApi?: ExtensionAPI }).__callMcpToolApi;
});

test("an extension calls a tool of a server its package declares through the session's connection, hidden from the model or not (#7066)", async () => {
	const result = await api.callMcpTool("declared", "lookup", { key: "plan" });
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
	const result = await api.callMcpTool("registered", "lookup", { key: "notes" });
	assert.deepEqual(result.content, [{ type: "text", text: "found notes at /registered" }]);
	assert.equal(fixture.calls.at(-1)?.authorization, "Bearer registered-credential");
});

test("an mcp.json entry that takes the place of the package's server is the one called (#7066)", async () => {
	await api.callMcpTool("replaced", "lookup", { key: "x" });
	assert.deepEqual(
		{ path: fixture.calls.at(-1)?.path, authorization: fixture.calls.at(-1)?.authorization },
		{ path: "/file-replaced", authorization: "Bearer file-credential" },
	);
});

test("an extension can't call a server another package declares, or one only mcp.json defines, and nothing is sent (#7066)", async () => {
	const before = fixture.calls.length;
	for (const server of ["foreign", "outsider", "unknown"]) {
		await assert.rejects(api.callMcpTool(server, "lookup", { key: "x" }), {
			message: new RegExp(
				`^MCP server "${server}" can't be called by extension ".*extension\\.ts": an extension can call only the MCP servers it registers or its package declares\\.$`,
			),
		});
	}
	assert.equal(fixture.calls.length, before);
});

test("a server turned off is refused as the model's call would be (#7066)", async () => {
	await assert.rejects(api.callMcpTool("off", "lookup", { key: "x" }), { message: 'MCP server "off" is disabled.' });
});

test("a signal cancels the call, and the server's timeout ends a slow one (#7066)", async () => {
	const cancelled = new AbortController();
	cancelled.abort();
	await assert.rejects(api.callMcpTool("declared", "lookup", { key: "x" }, { signal: cancelled.signal }));
	const started = Date.now();
	await assert.rejects(api.callMcpTool("declared", "lookup", { key: "slow" }), /timed out/i);
	assert.ok(
		Date.now() - started < 2_900,
		"the declared server's 1-second timeout ended the call before the tool answered",
	);
});

test("without Atomic's MCP support, such as under --no-mcp, a call is refused and reaches no server (#7066)", async () => {
	const registry = new McpServerRegistry();
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}), {
		message: 'MCP server "declared" is not connected: MCP has not started in this session.',
	});
	const stop = registry.serveToolCalls(async () => ({ content: [{ type: "text", text: "served" }] }));
	assert.deepEqual(await registry.callTool("declared", "lookup", {}, {}), {
		content: [{ type: "text", text: "served" }],
	});
	stop();
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}), /MCP has not started/);
});
