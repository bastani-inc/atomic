import assert from "node:assert/strict";
import { getCurrentTools, type Message } from "@bastani/atomic-ai";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import type { TUI } from "@bastani/atomic-tui";
import { Type } from "typebox";
import { afterEach, describe, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage.ts";
import type { ExtensionAPI, ExtensionCustomComponent } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { type JsonRpcRequest, LATEST_PROTOCOL_VERSION } from "../../src/extensions/mcp/client/index.ts";
import { createInMemoryTransportPair } from "../../src/extensions/mcp/client/testing/index.ts";
import { createMcpExtension } from "../../src/extensions/mcp/index.ts";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { createTestUiContext } from "./native-test-ui.ts";

/**
 * How long a session may take to show what a server listed once it connects. The in-memory server answers at once,
 * but the session's own work around the listing can take seconds on a loaded machine.
 */
const SERVER_SETTLED_TIMEOUT_MS = 10_000;
const untilSettled = (assertion: () => void) =>
	vi.waitFor(assertion, { timeout: SERVER_SETTLED_TIMEOUT_MS, interval: 5 });

const SEARCH = "mcp__docs__search";
const FETCH = "mcp__docs__fetch";
const LOOKUP = "mcp__docs__lookup";

/** A server process: the tools it lists now, and when it answers `initialize`. */
interface ServerProcess {
	tools: readonly string[];
	/** `initialize` is answered once this settles. */
	initialized?: Promise<void>;
	/** The process answers `initialize` with an error, so connecting to it fails. */
	failing?: boolean;
	/** Tells the client that the process lists other tools now; set once the process started. */
	listChanged?: () => void;
}

/** Starts the server process of the registration whose command is `label`; tools called on it are added to `calls`. */
function createFakeServer(label: string, process: ServerProcess, calls: string[]) {
	const pair = createInMemoryTransportPair();
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		const called = (request.params as { name?: string } | undefined)?.name;
		if (request.method === "tools/call") calls.push(`${label}:${called}`);
		const result =
			request.method === "initialize"
				? {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { tools: { listChanged: true } },
						serverInfo: { name: "docs", version: "1.0.0" },
					}
				: request.method === "tools/list"
					? {
							tools: process.tools.map((name) => ({
								name,
								description: `The ${name} tool.`,
								inputSchema: { type: "object" },
							})),
						}
					: request.method === "tools/call"
						? { content: [{ type: "text", text: `${called} answered by ${label}` }] }
						: {};
		const answer = () =>
			void pair.server.send(
				request.method === "initialize" && process.failing
					? { jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "server crashed" } }
					: { jsonrpc: "2.0", id: request.id, result },
			);
		if (request.method === "initialize" && process.initialized) void process.initialized.then(answer);
		else queueMicrotask(answer);
	});
	void pair.server.start();
	process.listChanged = () => void pair.server.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
	return pair.client;
}

/** The MCP tools a request declares. */
function requestMcpTools(messages: readonly Message[]): string[] {
	return getCurrentTools(messages as Message[])
		.map((tool) => tool.name)
		.filter((name) => name.startsWith("mcp__"))
		.sort();
}

/** The MCP tools each system message since `from` added and removed. */
function toolChanges(harness: Harness, from: number): { added: string[]; removed: string[] }[] {
	const mcp = (tools: readonly { name: string }[] | undefined) =>
		(tools ?? [])
			.map((tool) => tool.name)
			.filter((name) => name.startsWith("mcp__"))
			.sort();
	return harness.session.messages.slice(from).flatMap((message) => {
		if (message.role !== "system") return [];
		const change = { added: mcp(message.toolsAdded), removed: mcp(message.toolsRemoved) };
		return change.added.length > 0 || change.removed.length > 0 ? [change] : [];
	});
}

describe("MCP server re-registration (#6985)", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	/**
	 * A session with the `docs` server an extension registered, listing `fetch` and `search` as direct tools, after a
	 * first prompt declared them. The `hold` tool runs `held.run` in the middle of a run; the other calls of its response
	 * start after it, and `held.onToolCall` sees each one start. `manager()` opens the `/mcp` manager of a session bound
	 * to a terminal.
	 */
	async function setup() {
		let view: ExtensionCustomComponent | undefined;
		const processes = new Map<string, ServerProcess>([["docs-1", { tools: ["fetch", "search"] }]]);
		const connected: string[] = [];
		const calls: string[] = [];
		let api!: ExtensionAPI;
		const held: { run?: () => Promise<void>; onToolCall?: (name: string) => void } = {};
		const harness = await createHarness({
			extensionFactories: [
				// Before the MCP integration, so its tool_call handler sees a call before the integration waits for the
				// call's server.
				(atomic) => {
					api = atomic;
					atomic.registerMcpServer("docs", { command: "docs-1", exposure: "direct" });
					atomic.registerTool({
						name: "hold",
						label: "Hold",
						description: "Holds the run while the test changes the session.",
						parameters: Type.Object({}),
						executionMode: "sequential",
						execute: async () => {
							await held.run?.();
							return { content: [{ type: "text", text: "held" }], details: undefined };
						},
					});
					atomic.on("tool_call", (event) => held.onToolCall?.(event.toolName));
				},
				createMcpExtension({
					loadConfig: () => ({ servers: [], errors: [] }),
					credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
					createTransport: (entry) => {
						const command = "command" in entry.config ? (entry.config.command ?? "") : "";
						connected.push(command);
						return createFakeServer(command, processes.get(command) ?? { tools: [] }, calls);
					},
				}),
			],
		});
		harnesses.push(harness);
		initTheme("dark");
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({
				custom: (factory) =>
					new Promise((resolve) => {
						void Promise.resolve(
							factory({ requestRender: () => {} } as TUI, theme, new KeybindingsManager(), resolve),
						).then((component) => {
							view = component;
						});
					}),
			}),
		});
		await untilSettled(() => assert.ok(harness.session.getActiveToolNames().includes(SEARCH)));
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		/** Wait until the `docs` tools the session has registered as direct are `tools`, and the others hidden. */
		const untilListed = (tools: readonly string[]) =>
			untilSettled(() => {
				const direct = harness.session
					.getAllTools()
					.filter((tool) => tool.name.startsWith("mcp__docs__") && tool.exposure === "direct")
					.map((tool) => tool.name)
					.sort();
				assert.deepEqual(direct, tools.map((name) => `mcp__docs__${name}`).sort());
			});

		/**
		 * Register `docs` again, as a new server process that lists `tools`, and wait until it listed them. A process
		 * that answers `initialize` once `process.initialized` settles, or fails, is only waited for until it started.
		 * Returns the process.
		 */
		const reregister = async (tools: readonly string[], options: Omit<ServerProcess, "tools"> = {}) => {
			const command = `docs-${processes.size + 1}`;
			const process: ServerProcess = { tools, ...options };
			processes.set(command, process);
			api.registerMcpServer("docs", { command, exposure: "direct" });
			await untilSettled(() => assert.ok(connected.includes(command)));
			if (!options.initialized && !options.failing) await untilListed(tools);
			return process;
		};

		/** Open the `/mcp` manager; `choose(label)` moves to the item and opens it, `close()` leaves the manager. */
		const manager = async () => {
			view = undefined;
			const closed = harness.session.prompt("/mcp");
			const rendered = () => (view?.render(160).join("\n") ?? "").replace(/\x1b\[[0-9;]*m/g, "");
			await untilSettled(() => assert.match(rendered(), /MCP servers/));
			const shown = view!;
			const selected = () =>
				rendered()
					.split("\n")
					.find((line) => line.includes("∀ ")) ?? "";
			return {
				choose: async (label: string) => {
					await untilSettled(() => assert.match(rendered(), new RegExp(`\\b${label}\\b`)));
					shown.handleInput?.("\x1b[H");
					for (let moves = 0; !selected().includes(label); moves++) {
						assert.ok(moves < 10, `no item ${label} in:\n${rendered()}`);
						shown.handleInput?.("\x1b[B");
					}
					shown.handleInput?.("\r");
				},
				close: async () => {
					shown.handleInput?.("\x1b");
					await untilSettled(() => assert.match(rendered(), /MCP servers/));
					shown.handleInput?.("\x1b");
					await closed;
				},
			};
		};

		/** Make the current server process list `tools` instead, and wait until the session registered them. */
		const changeListing = async (tools: readonly string[]) => {
			const current = [...processes.values()].at(-1)!;
			current.tools = tools;
			current.listChanged?.();
			await untilListed(tools);
		};

		/**
		 * Run a prompt. With `whileHeld`, its first response calls `hold`, which runs `whileHeld` in the middle of the
		 * run. Returns the MCP tools the prompt's last request declares and the tool changes the prompt recorded.
		 */
		const prompt = async (whileHeld?: () => Promise<void>) => {
			held.run = whileHeld;
			let lastRequest: string[] | undefined;
			const reply = (context: { messages: readonly Message[] }) => {
				lastRequest = requestMcpTools(context.messages);
				return fauxAssistantMessage("done");
			};
			harness.setResponses(
				whileHeld ? [fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }), reply] : [reply],
			);
			const from = harness.session.messages.length;
			try {
				await harness.session.prompt("go");
			} finally {
				held.run = undefined;
			}
			assert.ok(lastRequest);
			return { lastRequest, changes: toolChanges(harness, from) };
		};

		const setSearchActive = (active: boolean) => {
			const others = harness.session.getActiveToolNames().filter((name) => name !== SEARCH);
			harness.session.setActiveToolsByName(active ? [...others, SEARCH] : others);
		};
		return { harness, held, calls, reregister, changeListing, untilListed, manager, prompt, setSearchActive };
	}

	it("keeps the activation of a server's tools re-registered mid-run, so the next request removes none (#6985)", async () => {
		const { harness, reregister, prompt } = await setup();

		const { lastRequest, changes } = await prompt(() => reregister(["fetch", "search"]));

		assert.deepEqual(lastRequest, [FETCH, SEARCH]);
		assert.deepEqual(changes, []);
		assert.ok(harness.session.getActiveToolNames().includes(FETCH));
		assert.ok(harness.session.getActiveToolNames().includes(SEARCH));
	});

	it("removes the tools a re-registered server no longer lists and adds the new ones mid-run (#6985)", async () => {
		const { harness, reregister, prompt } = await setup();

		const { lastRequest, changes } = await prompt(() => reregister(["lookup", "search"]));

		assert.deepEqual(lastRequest, [LOOKUP, SEARCH]);
		assert.deepEqual(changes, [{ added: [LOOKUP], removed: [FETCH] }]);
		assert.equal(harness.session.getActiveToolNames().includes(FETCH), false);
		assert.equal(harness.session.getAllTools().find((tool) => tool.name === FETCH)?.exposure, "hidden");
	});

	it("keeps a tool the user deactivated inactive when its server is re-registered mid-run (#6985)", async () => {
		const { harness, reregister, prompt, setSearchActive } = await setup();
		setSearchActive(false);
		assert.deepEqual((await prompt()).changes, [{ added: [], removed: [SEARCH] }]);

		const { lastRequest, changes } = await prompt(() => reregister(["fetch", "search"]));

		assert.deepEqual(lastRequest, [FETCH]);
		assert.deepEqual(changes, []);
		assert.equal(harness.session.getActiveToolNames().includes(SEARCH), false);
	});

	it("gives the tools a server stops listing and lists again the activation they had, mid-run (#6985)", async () => {
		const { harness, changeListing, prompt, setSearchActive } = await setup();
		setSearchActive(false);
		assert.deepEqual((await prompt()).changes, [{ added: [], removed: [SEARCH] }]);

		const { lastRequest, changes } = await prompt(async () => {
			await changeListing([]);
			await changeListing(["fetch", "search"]);
		});

		assert.deepEqual(lastRequest, [FETCH]);
		assert.deepEqual(changes, []);
		assert.equal(harness.session.getActiveToolNames().includes(SEARCH), false);
	});

	it("gives a server's tools the activation they had when /mcp disables and enables it, and keeps the one the user turned off off (#6985)", async () => {
		const { harness, untilListed, manager, prompt, setSearchActive } = await setup();
		setSearchActive(false);
		assert.deepEqual((await prompt()).changes, [{ added: [], removed: [SEARCH] }]);

		const ui = await manager();
		await ui.choose("docs");
		await ui.choose("Disable");
		await untilListed([]);
		assert.deepEqual((await prompt()).changes, [{ added: [], removed: [FETCH] }]);
		await ui.choose("Enable");
		await untilListed(["fetch", "search"]);
		await ui.close();

		const { lastRequest, changes } = await prompt();
		assert.deepEqual(lastRequest, [FETCH]);
		assert.deepEqual(changes, [{ added: [FETCH], removed: [] }]);
		assert.equal(harness.session.getActiveToolNames().includes(SEARCH), false);
	});

	it("gives a replaced server's tools their activation back when /mcp reconnect succeeds after the new server failed to connect (#6985)", async () => {
		const { harness, reregister, untilListed, prompt, setSearchActive } = await setup();
		setSearchActive(false);
		assert.deepEqual((await prompt()).changes, [{ added: [], removed: [SEARCH] }]);

		const replacement = await reregister(["fetch", "search"], { failing: true });
		await untilListed([]);
		const down = await prompt();
		assert.deepEqual(down.lastRequest, []);
		assert.deepEqual(down.changes, [{ added: [], removed: [FETCH] }]);

		replacement.failing = false;
		await harness.session.prompt("/mcp reconnect docs");
		await untilListed(["fetch", "search"]);

		const { lastRequest, changes } = await prompt();
		assert.deepEqual(lastRequest, [FETCH]);
		assert.deepEqual(changes, [{ added: [FETCH], removed: [] }]);
		assert.equal(harness.session.getActiveToolNames().includes(SEARCH), false);
	});

	it("runs a call that starts while its server is replaced on the new server process, never the replaced one (#6985)", async () => {
		const { harness, held, calls, reregister } = await setup();
		let initialize!: () => void;
		const initialized = new Promise<void>((resolve) => {
			initialize = resolve;
		});
		// `search` starts after `hold` replaced the server, while the new process has not answered `initialize`: the
		// process answers once the call started.
		held.run = async () => {
			await reregister(["fetch", "search"], { initialized });
		};
		let startedInGap = false;
		held.onToolCall = (name) => {
			if (name !== SEARCH) return;
			startedInGap = harness.session.getAllTools().find((tool) => tool.name === SEARCH)?.exposure === "hidden";
			initialize();
		};
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("hold", {}), fauxToolCall(SEARCH, {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = harness.session.messages.findLast(
			(message) => message.role === "toolResult" && message.toolName === SEARCH,
		);
		assert.equal(startedInGap, true);
		assert.equal(result?.role === "toolResult" && result.isError, false);
		assert.deepEqual(calls, ["docs-2:search"]);
		assert.ok(harness.session.getActiveToolNames().includes(SEARCH));
	});

	/**
	 * Every sequence of up to three steps, run in the middle of a run: re-register the server as one that lists the
	 * same tools, or `lookup` instead of `fetch`, or deactivate or activate `search` as the user. Expected activation
	 * follows the invariants: a tool listed again keeps the activation it had when its server was replaced (I1), one
	 * no longer listed is inactive and a tool the session never had activates on registration (I2), and the user's
	 * choices stand (I3).
	 */
	type Step = "same" | "swap" | "deactivate" | "activate";
	const STEPS: readonly Step[] = ["same", "swap", "deactivate", "activate"];
	const sequences: Step[][] = [];
	for (let length = 1; length <= 3; length++) {
		const grow = (prefix: Step[]) => {
			if (prefix.length === length) sequences.push(prefix);
			else for (const step of STEPS) grow([...prefix, step]);
		};
		grow([]);
	}

	/** The activation the invariants ask for after `steps`, from the start's `fetch` and `search`, both active. */
	function expectedActive(steps: readonly Step[]): string[] {
		let listed = new Set(["fetch", "search"]);
		const active = new Set(["fetch", "search"]);
		const known = new Set(listed);
		/** Whether each tool a replaced server listed was active then. */
		const activeWhenReplaced = new Map<string, boolean>();
		for (const step of steps) {
			if (step === "deactivate") active.delete("search");
			else if (step === "activate") active.add("search");
			else {
				for (const name of listed) {
					activeWhenReplaced.set(name, active.has(name));
					active.delete(name);
				}
				listed = new Set(step === "same" ? ["fetch", "search"] : ["lookup", "search"]);
				for (const name of listed) {
					if (known.has(name) ? activeWhenReplaced.get(name) : true) active.add(name);
					known.add(name);
				}
			}
		}
		return [...active].map((name) => `mcp__docs__${name}`).sort();
	}

	it.each(sequences.map((steps) => [steps.join(" → "), steps] as const))(
		"keeps the activation the invariants ask for after %s mid-run, and at the next prompt (#6985)",
		async (_name, steps) => {
			const { reregister, prompt, setSearchActive } = await setup();
			const expected = expectedActive(steps);
			const declared = [FETCH, SEARCH];
			const run = await prompt(async () => {
				for (const step of steps) {
					if (step === "same") await reregister(["fetch", "search"]);
					else if (step === "swap") await reregister(["lookup", "search"]);
					else setSearchActive(step === "activate");
				}
			});
			assert.deepEqual(run.lastRequest, expected);
			const added = expected.filter((name) => !declared.includes(name));
			const removed = declared.filter((name) => !expected.includes(name));
			assert.deepEqual(run.changes, added.length > 0 || removed.length > 0 ? [{ added, removed }] : []);

			const next = await prompt();
			assert.deepEqual(next.lastRequest, expected);
			assert.deepEqual(next.changes, []);
		},
	);
});
