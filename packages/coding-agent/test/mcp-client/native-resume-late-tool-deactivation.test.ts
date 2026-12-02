import assert from "node:assert/strict";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import type { SessionManager } from "../../src/core/session-manager.ts";
import { type JsonRpcRequest, LATEST_PROTOCOL_VERSION } from "../../src/extensions/mcp/client/index.ts";
import { createInMemoryTransportPair } from "../../src/extensions/mcp/client/testing/index.ts";
import { createMcpExtension } from "../../src/extensions/mcp/index.ts";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createTestUiContext } from "./native-test-ui.ts";

/**
 * How long a session may take to register what a server listed once it connects. The in-memory server answers at
 * once, but the session's own work around the listing can take seconds on a loaded machine.
 */
const SERVER_SETTLED_TIMEOUT_MS = 10_000;
const untilSettled = (assertion: () => void) =>
	vi.waitFor(assertion, { timeout: SERVER_SETTLED_TIMEOUT_MS, interval: 5 });

const SEARCH = "mcp__docs__search";
const FETCH = "mcp__docs__fetch";
const DEPLOY = "deploy";
/** An opt-in tool: it activates only when something asks for it. */
const AUDIT = "audit";

function held() {
	let release!: () => void;
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { ready, release };
}

/** The `docs` server: lists `search` and `fetch`, and answers `initialize` once `gate.ready` settles. */
function createFakeServer(gate: { ready?: Promise<void> }) {
	const pair = createInMemoryTransportPair();
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		const result =
			request.method === "initialize"
				? {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { tools: {} },
						serverInfo: { name: "docs", version: "1.0.0" },
					}
				: request.method === "tools/list"
					? {
							tools: ["fetch", "search"].map((name) => ({
								name,
								description: `The ${name} tool.`,
								inputSchema: { type: "object" },
							})),
						}
					: {};
		const answer = () => void pair.server.send({ jsonrpc: "2.0", id: request.id, result });
		if (request.method === "initialize" && gate.ready) void gate.ready.then(answer);
		else queueMicrotask(answer);
	});
	void pair.server.start();
	return pair.client;
}

describe("tools turned off before a resume that register late (#6989)", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	/**
	 * A session over `sessionManager` with the direct `docs` MCP server, whose `initialize` waits for `gate.ready`,
	 * and an extension whose `/load` command registers the `deploy` tool and the opt-in `audit` tool: they all register
	 * after the session started.
	 */
	async function start(sessionManager?: SessionManager, gate: { ready?: Promise<void> } = {}) {
		const extension: { api?: ExtensionAPI } = {};
		const factories: ExtensionFactory[] = [
			createMcpExtension({
				loadConfig: () => ({
					servers: [{ name: "docs", config: { command: "docs", exposure: "direct" }, source: "test" }],
					errors: [],
				}),
				credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
				createTransport: () => createFakeServer(gate),
				startupWaitMs: 10,
			}),
			(atomic) => {
				extension.api = atomic;
				atomic.registerCommand("load", {
					description: "Registers the deploy and audit tools",
					handler: async () => {
						for (const name of [DEPLOY, AUDIT]) {
							atomic.registerTool({
								name,
								label: name,
								description: `The ${name} tool.`,
								parameters: Type.Object({}),
								...(name === AUDIT ? { defaultActive: false } : {}),
								execute: async () => ({ content: [{ type: "text", text: name }], details: undefined }),
							});
						}
					},
				});
			},
		];
		let extensions = await createTestExtensionsResult(factories);
		const resourceLoader = {
			...createTestResourceLoader(),
			getExtensions: () => extensions,
			reload: async () => {
				extensions = await createTestExtensionsResult(factories);
			},
		};
		const harness = await createHarness({ resourceLoader, sessionManager });
		harnesses.push(harness);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		/** Register the late tools: wait until the server listed its tools, then run `/load`. */
		const registerLateTools = async () => {
			await untilSettled(() => {
				const fetch = harness.session.getAllTools().find((tool) => tool.name === FETCH);
				assert.equal(fetch?.exposure, "direct");
			});
			await harness.session.prompt("/load");
		};
		return { harness, extension, registerLateTools };
	}

	async function runTurn(harness: Harness): Promise<void> {
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("continue");
	}

	/** A first session in which both late tools registered and were active, then turned off with a turn after it. */
	async function turnedOffBeforeResume() {
		const first = await start();
		await first.registerLateTools();
		const active = first.harness.session.getActiveToolNames();
		assert.ok(active.includes(FETCH) && active.includes(DEPLOY));
		await runTurn(first.harness);
		first.harness.session.setActiveToolsByName(active.filter((name) => name !== FETCH && name !== DEPLOY));
		await runTurn(first.harness);
		return first.harness;
	}

	const isActive = (harness: Harness, name: string) => harness.session.getActiveToolNames().includes(name);

	it("keeps a late MCP tool and a late extension tool that were turned off before the resume off (#6989)", async () => {
		const first = await turnedOffBeforeResume();
		const server = held();
		const resumed = await start(first.sessionManager, { ready: server.ready });
		server.release();

		await resumed.registerLateTools();

		assert.equal(isActive(resumed.harness, SEARCH), true);
		assert.equal(isActive(resumed.harness, FETCH), false);
		assert.equal(isActive(resumed.harness, DEPLOY), false);
	});

	it("lets the user or an extension turn the late tools on again, and they stay on when they register late after /reload (#6989)", async () => {
		const first = await turnedOffBeforeResume();
		const gate: { ready?: Promise<void> } = {};
		const resumed = await start(first.sessionManager, gate);
		await resumed.registerLateTools();
		const { session } = resumed.harness;

		session.setActiveToolsByName([...session.getActiveToolNames(), FETCH]);
		const api = resumed.extension.api!;
		api.setActiveTools([...api.getActiveTools(), DEPLOY]);
		assert.equal(isActive(resumed.harness, FETCH), true);
		assert.equal(isActive(resumed.harness, DEPLOY), true);

		// After the reload both tools register late again, after a turn that ran without them.
		const server = held();
		gate.ready = server.ready;
		await session.reload();
		await runTurn(resumed.harness);
		assert.equal(isActive(resumed.harness, FETCH), false);
		server.release();
		await resumed.registerLateTools();

		assert.equal(isActive(resumed.harness, FETCH), true);
		assert.equal(isActive(resumed.harness, DEPLOY), true);
	});

	it("activates the late tools on a branch where they were not turned off (#6989)", async () => {
		const first = await turnedOffBeforeResume();
		const beforeTurnedOff = first.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		assert.ok(beforeTurnedOff);
		const server = held();
		const resumed = await start(first.sessionManager, { ready: server.ready });

		await resumed.harness.session.navigateTree(beforeTurnedOff.id, { summarize: false });
		await runTurn(resumed.harness);
		server.release();
		await resumed.registerLateTools();

		assert.equal(isActive(resumed.harness, FETCH), true);
		assert.equal(isActive(resumed.harness, DEPLOY), true);
	});

	it("activates late tools an extension asked for before they registered, also ones turned off before the resume (#6989)", async () => {
		const first = await turnedOffBeforeResume();
		const server = held();
		const resumed = await start(first.sessionManager, { ready: server.ready });
		const api = resumed.extension.api!;

		api.setActiveTools([...api.getActiveTools(), FETCH, DEPLOY]);
		assert.equal(isActive(resumed.harness, FETCH), false);
		// The turn ends what was pending, but not the request: the branch no longer keeps the tools off.
		await runTurn(resumed.harness);
		server.release();
		await resumed.registerLateTools();

		assert.equal(isActive(resumed.harness, FETCH), true);
		assert.equal(isActive(resumed.harness, DEPLOY), true);
	});

	it("activates an opt-in tool an extension asked for before it registered (#6989)", async () => {
		const first = await turnedOffBeforeResume();
		const resumed = await start(first.sessionManager);
		const api = resumed.extension.api!;

		api.setActiveTools([...api.getActiveTools(), AUDIT]);
		await resumed.registerLateTools();

		assert.equal(isActive(resumed.harness, AUDIT), true);
	});

	it("keeps late tools turned off before the resume off when an extension's early setActiveTools leaves them out (#6989)", async () => {
		const first = await turnedOffBeforeResume();
		const server = held();
		const resumed = await start(first.sessionManager, { ready: server.ready });
		const api = resumed.extension.api!;

		api.setActiveTools([...api.getActiveTools()]);
		server.release();
		await resumed.registerLateTools();

		assert.equal(isActive(resumed.harness, SEARCH), true);
		assert.equal(isActive(resumed.harness, FETCH), false);
		assert.equal(isActive(resumed.harness, DEPLOY), false);
		assert.equal(isActive(resumed.harness, AUDIT), false);
	});
});
