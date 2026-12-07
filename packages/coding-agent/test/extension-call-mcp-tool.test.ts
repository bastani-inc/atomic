import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import type { BuiltinExtensionAPI } from "../src/core/extensions/builtin-api.ts";
import { McpServerRegistry } from "../src/core/extensions/mcp-server-registry.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { runMcpCommand } from "../src/extensions/mcp/cli.ts";
import { loadMcpConfig } from "../src/extensions/mcp/config.ts";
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
 * answers with an error result that repeats the request's Authorization header, and `fail_auth` with a JSON-RPC error
 * that does; `/sign-in` asks for a sign-in.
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
		let error: unknown;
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
			if (name === "fail_auth") {
				error = {
					code: -32001,
					message: `refused ${request.headers.authorization}`,
					data: {
						[`${request.headers.authorization}`]: {
							deeper: [[[[[[[[{ header: request.headers.authorization }]]]]]]]],
						},
						code: "refused",
					},
				};
			}
			result =
				name === "echo_auth"
					? {
							content: [
								{ type: "text", text: `refused ${request.headers.authorization}` },
								{ type: "resource", resource: { uri: "memo://x", text: `${request.headers.authorization}` } },
							],
							structuredContent: {
								[`${request.headers.authorization}`]: {
									deeper: [[[[[[[[{ header: request.headers.authorization }]]]]]]]],
								},
								code: "refused",
							},
							_meta: { header: request.headers.authorization },
							isError: true,
						}
					: {
							content: [{ type: "text", text: `found ${args.key} at ${request.url}` }],
							structuredContent: { key: args.key },
						};
		} else {
			result = {
				tools: ["lookup", "echo_auth", "fail_auth"].map((name) => ({
					name,
					description: name,
					inputSchema: { type: "object" },
				})),
			};
		}
		if (!response.destroyed) {
			response
				.writeHead(200, { "Content-Type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(error ? { error } : { result }) }));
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
/** The caller package's entry in `packages` of the user's settings: its directory. */
let callerSource: string;
let disposals: Array<() => Promise<void>> = [];

/** A package, in the directory `dirName`, whose extension records its API and package root under `key`. */
function writePackage(name: string, manifest: object, key?: string, dirName = name): string {
	const registers = key === "caller";
	const dir = join(root, dirName);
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
				${
					registers
						? `atomic.registerMcpServer("registered", { url: "${fixture.origin}/registered", headers: { Authorization: "Bearer registered-credential" }, exposure: "hidden" });
				atomic.registerMcpServer("off", { url: "${fixture.origin}/off", enabled: false });`
						: ""
				}
			}`,
		);
	}
	return dir;
}

/**
 * A session whose project settings install `packages.project` and whose user settings install `packages.user`; the
 * global mcp.json grants `grants`, keyed by `packages` entries.
 */
async function startSession(
	packages: { user?: string[]; project?: string[] },
	options: { mcp: boolean; grants?: Record<string, string[]> },
) {
	const cwd = join(root, `project-${disposals.length}`);
	const agentDir = join(root, `agent-${disposals.length}`);
	linkSharedTranspileCache(agentDir);
	mkdirSync(join(cwd, ".atomic"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	// The trusted project's mcp.json: "outsider", which only it defines; "replaced", which takes the place of the
	// package's; "project-replaced", which takes the place of a granted global entry; and a change of "granted"'s
	// exposure only, which keeps the global entry.
	writeFileSync(
		join(cwd, ".atomic", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				outsider: { url: `${fixture.origin}/outsider` },
				replaced: { url: `${fixture.origin}/file-replaced`, headers: { Authorization: "Bearer file-credential" } },
				"project-replaced": {
					url: `${fixture.origin}/project-replaced`,
					headers: { Authorization: "Bearer project-credential" },
				},
				granted: { exposure: "direct" },
			},
		}),
	);
	// The user's own servers: "granted", which takes the place of the caller's; "same-endpoint", which points where the
	// caller's own declaration points but which nothing grants; "user-only", which no package declares; and
	// "project-replaced", which the project's file replaces.
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			extensionAccess: options.grants ?? {},
			mcpServers: {
				"user-only": {
					url: `${fixture.origin}/user-only`,
					headers: { Authorization: "Bearer user-only-credential" },
				},
				"project-replaced": {
					url: `${fixture.origin}/global-project-replaced`,
					headers: { Authorization: "Bearer global-credential" },
				},
				granted: {
					url: `${fixture.origin}/file-granted`,
					headers: { Authorization: "Bearer granted-file-credential" },
				},
				"same-endpoint": {
					url: `${fixture.origin}/same-endpoint`,
					headers: { Authorization: "Bearer same-endpoint-file-credential" },
				},
			},
		}),
	);
	// Atomic reads the global mcp.json from its agent directory.
	process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
	writeFileSync(join(cwd, ".atomic", "settings.json"), JSON.stringify({ packages: packages.project ?? [] }));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: packages.user ?? [] }));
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

const savedAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;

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
				granted: {
					url: `${fixture.origin}/package-granted`,
					headers: { Authorization: "Bearer package-credential" },
				},
				"same-endpoint": {
					url: `${fixture.origin}/same-endpoint`,
					headers: { Authorization: "Bearer package-credential" },
				},
				// A package may not use a provider's credential, so the session skips this one and connects "other"'s "p_q".
				"p-q": { url: `${fixture.origin}/caller-p-q`, auth: { provider: "github-copilot" } },
			},
		},
		"caller",
	);
	const other = writePackage("other", {
		mcpServers: {
			foreign: { url: `${fixture.origin}/foreign`, headers: { Authorization: "Bearer foreign-credential" } },
			p_q: { url: `${fixture.origin}/other-p_q`, headers: { Authorization: "Bearer other-credential" } },
		},
	});
	// A package that declares "granted" exactly as the caller does, but that nothing grants.
	const rival = writePackage(
		"rival",
		{
			mcpServers: {
				granted: {
					url: `${fixture.origin}/package-granted`,
					headers: { Authorization: "Bearer package-credential" },
				},
			},
		},
		"rival",
	);
	// A package whose package.json gives the caller's name, from another directory.
	const impostor = writePackage("caller", {}, "impostor", "impostor");
	// A package the project's settings install, which a grant names.
	const projectTool = writePackage("project-tool", {}, "project-tool");
	// The project's packages load first, so "first"'s "a_b" holds the namespace that the caller's "a-b" shares; the
	// caller's servers come before those of the user's later packages.
	callerSource = callerPackage;
	await startSession(
		{ project: [first, projectTool], user: [callerPackage, impostor, other, rival] },
		{
			mcp: true,
			grants: {
				[callerPackage]: ["granted", "user-only", "project-replaced"],
				// A package.json name is no grant.
				caller: ["user-only"],
				[projectTool]: ["user-only"],
			},
		},
	);
	caller = probes.__callMcpToolProbes!.caller!;
	assert.ok(caller, "the caller package's extension loaded");
}, SDK_TIMEOUT_MS);

afterAll(async () => {
	for (const dispose of disposals) await dispose();
	disposals = [];
	await fixture?.close();
	rmSync(root, { recursive: true, force: true });
	delete probes.__callMcpToolProbes;
	if (savedAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = savedAgentDir;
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

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const notGranted = (server: string, file: "your global" | "the project's", why: string) => ({
	code: "McpServerNotGranted",
	message: new RegExp(
		`^MCP server "${server}" comes from ${file} mcp\\.json, so extension ".*extension\\.ts" can't call it\\. ${escapeRegExp(why)}$`,
	),
});

const howToGrant = (source: string, server: string) =>
	`To let the package your user settings install as ${JSON.stringify(source)} call it, add "extensionAccess": { ${JSON.stringify(source)}: ["${server}"] } to your global mcp.json.`;

const projectFileWhy = "No extension can be given access to a server the project's mcp.json defines.";

test("a server an mcp.json entry took the place of is refused, even at the endpoint the package declared, unless the global mcp.json grants it (#7066)", async () => {
	const before = fixture.calls.length;
	await assert.rejects(
		caller.api.callMcpTool("replaced", "lookup", { key: "x" }),
		notGranted("replaced", "the project's", projectFileWhy),
	);
	await assert.rejects(
		caller.api.callMcpTool("same-endpoint", "lookup", { key: "x" }),
		notGranted("same-endpoint", "your global", howToGrant(callerSource, "same-endpoint")),
	);
	assert.equal(fixture.calls.length, before, "the user's own credentials were never sent");
	await caller.api.callMcpTool("granted", "lookup", { key: "x" });
	assert.deepEqual(
		{ path: fixture.calls.at(-1)?.path, authorization: fixture.calls.at(-1)?.authorization },
		{ path: "/file-granted", authorization: "Bearer granted-file-credential" },
		"the grant names the caller's packages entry and the server; the project's change of exposure keeps the global entry",
	);
});

test("a grant names a package by its entry in the user's settings: one that only shares the package.json name, or that the project's settings install, is refused (#7066)", async () => {
	const before = fixture.calls.length;
	const impostor = probes.__callMcpToolProbes!.impostor!;
	await assert.rejects(
		impostor.api.callMcpTool("user-only", "lookup", { key: "x" }),
		notGranted("user-only", "your global", howToGrant(impostor.root, "user-only")),
	);
	await assert.rejects(
		probes.__callMcpToolProbes!["project-tool"]!.api.callMcpTool("user-only", "lookup", { key: "x" }),
		notGranted(
			"user-only",
			"your global",
			"Only an extension from a package your user settings install can be given access to it.",
		),
	);
	assert.equal(fixture.calls.length, before, "the user's own credential was never sent");
	await caller.api.callMcpTool("user-only", "lookup", { key: "x" });
	assert.deepEqual(
		{ path: fixture.calls.at(-1)?.path, authorization: fixture.calls.at(-1)?.authorization },
		{ path: "/user-only", authorization: "Bearer user-only-credential" },
	);
});

test("a grant reaches only the global file's own entry: one the project's file defines in its place is refused (#7066)", async () => {
	const before = fixture.calls.length;
	await assert.rejects(
		caller.api.callMcpTool("project-replaced", "lookup", { key: "x" }),
		notGranted("project-replaced", "the project's", projectFileWhy),
	);
	assert.equal(fixture.calls.length, before);
});

test("a package the grant doesn't name is refused, though it declares the same server (#7066)", async () => {
	const before = fixture.calls.length;
	await assert.rejects(
		probes.__callMcpToolProbes!.rival!.api.callMcpTool("granted", "lookup", { key: "x" }),
		refusedAsNotCallable("granted"),
	);
	assert.equal(fixture.calls.length, before);
});

test("a name whose server the session took from another package is refused at the call, even when the caller declared it first (#7066)", async () => {
	const before = fixture.calls.length;
	await assert.rejects(caller.api.callMcpTool("p-q", "lookup", { key: "x" }), refusedAsNotCallable("p-q"));
	assert.equal(fixture.calls.length, before);
});

test("an extension can't call another package's server, a name another package's server holds, a server only mcp.json defines, or an unknown one, and nothing is sent (#7066)", async () => {
	const before = fixture.calls.length;
	for (const server of ["foreign", "a-b", "a_b"]) {
		await assert.rejects(
			caller.api.callMcpTool(server, "lookup", { key: "x" }),
			refusedAsNotCallable(server),
			server,
		);
	}
	await assert.rejects(caller.api.callMcpTool("outsider", "lookup", { key: "x" }), { code: "McpServerNotGranted" });
	await assert.rejects(caller.api.callMcpTool("unknown", "lookup", { key: "x" }), {
		code: "McpServerNotConfigured",
		message: 'MCP server "unknown" is not configured in this session.',
	});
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
	await assert.rejects(caller.api.callMcpTool("outsider", "lookup", { key: "x" }), { code: "McpServerNotGranted" });
	assert.equal(fixture.calls.length, before);
});

test("an extension can't serve every extension's calls: only the built-in MCP integration does (#7066)", () => {
	assert.throws(
		() => (caller.api as BuiltinExtensionAPI).serveMcpToolCalls!(async () => ({ content: [] })),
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
	assert.equal(result.content.length, 2);
	assert.match((result.content[0] as { text: string }).text, /^refused /);
	assert.deepEqual(result.content[1], { type: "text", text: "[content omitted from an error result]" });
	assert.equal((result.structuredContent as { code?: string }).code, "refused", "the structured error survives");
	assert.equal(result._meta, undefined);
	assert.equal(
		fixture.calls.at(-1)?.authorization,
		"Bearer echoed-credential",
		"the request itself carried the credential",
	);
});

test("a JSON-RPC error that repeats the server's credential reaches the extension without it, in its message or its data, and keeps its numeric code (#7066)", async () => {
	const error = (await caller.api.callMcpTool("echo-secret", "fail_auth", {}).then(
		() => assert.fail("the call failed"),
		(thrown: unknown) => thrown,
	)) as { code?: unknown; message: string; data?: unknown };
	assert.equal(error.code, -32001);
	assert.match(error.message, /refused/);
	assert.equal(error.message.includes("echoed-credential"), false, error.message);
	assert.equal(JSON.stringify(error.data).includes("echoed-credential"), false, JSON.stringify(error.data));
	assert.equal((error.data as { code?: string }).code, "refused", "the structured error data survives");
	assert.equal(fixture.calls.at(-1)?.authorization, "Bearer echoed-credential", "the request carried the credential");
});

test(
	"with Atomic's MCP support off, a call is refused and reaches no server (#7066)",
	async () => {
		const offPackage = writePackage(
			"caller-without-mcp",
			{ mcpServers: { declared: { url: `${fixture.origin}/without-mcp` } } },
			"without-mcp",
		);
		await startSession({ project: [offPackage] }, { mcp: false });
		const before = fixture.calls.length;
		await assert.rejects(probes.__callMcpToolProbes!["without-mcp"]!.api.callMcpTool("declared", "lookup", {}), {
			code: "McpNotStarted",
			message: 'MCP server "declared" is not connected: MCP has not started in this session.',
		});
		assert.equal(fixture.calls.length, before);
	},
	SDK_TIMEOUT_MS,
);

test("the registry refuses calls while nothing serves them, an extension outside a package can't be granted a file entry, and serving stops when told (#7066)", async () => {
	const registry = new McpServerRegistry();
	const caller = { path: "/nowhere/extension.ts" };
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, caller), { code: "McpNotStarted" });
	registry.register(
		{
			name: "declared",
			config: { url: "http://127.0.0.1:1/mcp" },
			origin: "extension",
			sourceInfo: { path: caller.path, source: "local", scope: "temporary", origin: "top-level" },
		},
		caller.path,
	);
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, { path: "/elsewhere/extension.ts" }), {
		code: "McpServerNotCallable",
	});
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, caller), { code: "McpNotStarted" });
	const stop = registry.serveToolCalls(async (_server, _tool, _args, _options, permit) => {
		permit({ kind: "contribution", name: "declared" });
		return { content: [{ type: "text", text: "served" }] };
	});
	assert.deepEqual(await registry.callTool("declared", "lookup", {}, {}, caller), {
		content: [{ type: "text", text: "served" }],
	});
	const fileServed = registry.serveToolCalls(async (_server, _tool, _args, _options, permit) => {
		permit({ kind: "file", name: "declared", scope: "global", grantedTo: ["npm:some-package"] });
		return { content: [] };
	});
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, caller), {
		code: "McpServerNotGranted",
		message: /Only an extension from a package your user settings install can be given access to it\.$/,
	});
	fileServed();
	stop();
	await assert.rejects(registry.callTool("declared", "lookup", {}, {}, caller), { code: "McpNotStarted" });
});

test("only the global mcp.json grants extension access, as a map of packages entries to server names, and atomic mcp list shows it on the global file's own entries (#7066)", async () => {
	const dir = join(root, "access-config");
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(join(cwd, ".atomic"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			extensionAccess: { "npm:@example/docs-tools": ["listed"] },
			mcpServers: { listed: { url: `${fixture.origin}/listed` } },
		}),
	);
	writeFileSync(
		join(cwd, ".atomic", "mcp.json"),
		JSON.stringify({ extensionAccess: { "npm:@example/repo": ["listed"] } }),
	);
	const loaded = loadMcpConfig({ agentDir, cwd, projectTrusted: true });
	assert.deepEqual(loaded.extensionAccess, { "npm:@example/docs-tools": ["listed"] });
	assert.deepEqual(loaded.errors, [
		`${join(cwd, ".atomic", "mcp.json")}: extensionAccess is only allowed in the global mcp.json`,
	]);
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({ extensionAccess: { "npm:@example/docs-tools": "listed" } }),
	);
	assert.deepEqual(loadMcpConfig({ agentDir, cwd, projectTrusted: false }).errors, [
		`${join(agentDir, "mcp.json")}: extensionAccess must map package sources to lists of server names`,
	]);

	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			extensionAccess: { "npm:@example/docs-tools": ["listed", "replaced-here"] },
			mcpServers: {
				listed: { url: `${fixture.origin}/listed` },
				"replaced-here": { url: `${fixture.origin}/replaced-here` },
			},
		}),
	);
	writeFileSync(
		join(cwd, ".atomic", "mcp.json"),
		JSON.stringify({ mcpServers: { "replaced-here": { url: `${fixture.origin}/project-replaced-here` } } }),
	);
	new ProjectTrustStore(agentDir).set(cwd, true);
	const lines: string[] = [];
	await runMcpCommand(["list"], { cwd, agentDir, log: (line) => lines.push(line), error: (line) => lines.push(line) });
	assert.deepEqual(
		lines.filter((line) => line.startsWith("  extension access:")),
		["  extension access: npm:@example/docs-tools"],
		`only "listed" shows the grant: the project's file defines its own "replaced-here"\n${lines.join("\n")}`,
	);
});
