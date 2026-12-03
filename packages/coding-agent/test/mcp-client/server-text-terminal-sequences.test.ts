import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setKeybindings, type TUI } from "@bastani/atomic-tui";
import { afterEach, beforeAll, describe, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { runMcpCommand } from "../../src/extensions/mcp/cli.ts";
import type { McpServerEntry } from "../../src/extensions/mcp/config.ts";
import { createMcpExtension } from "../../src/extensions/mcp/index.ts";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.ts";
import { createDefaultTransport } from "../../src/extensions/mcp/runtime.ts";
import { McpManagerView } from "../../src/extensions/mcp/ui.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "../suite/harness.ts";
import { createTestUiContext } from "./native-test-ui.js";

const STDERR_FIXTURE = fileURLToPath(new URL("./fixtures/stderr-server.mjs", import.meta.url));

const HOSTILE = "\u001b]0;title\u0007\u001b]52;c;aGVsbG8=\u0007\u001b[2Jboom\u009b2J\u009d0;t\u009c \u202etxt";
const SHOWN = "boom <U+202E>txt";
const UNSAFE = /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]|\u001b\](?:0|52);|\u001b\[2J/u;

function asciiJson(text: string): string {
	return JSON.stringify(text).replace(
		/[\u007f-\uffff]/gu,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function assertInert(text: string, label: string): void {
	assert.equal(UNSAFE.test(text), false, `${label}: ${JSON.stringify(text)}`);
	assert.ok(text.includes(SHOWN), `${label} lost its visible text: ${JSON.stringify(text)}`);
}

describe("server text shown by the MCP extension", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	it("reaches the terminal from the /mcp menus without its terminal sequences (#4889)", () => {
		setKeybindings(new KeybindingsManager());
		const view = new McpManagerView({ requestRender: vi.fn() } as unknown as TUI, theme, new KeybindingsManager());
		void view.menu(() => ({
			title: `Tools of ${HOSTILE}`,
			details: `Exposure ${HOSTILE}`,
			error: `failed: ${HOSTILE}`,
			items: [{ value: "tool", label: HOSTILE, description: HOSTILE }],
			confirmLabel: "back",
			cancelLabel: "back",
		}));
		const menu = view.render(160).join("\n");
		assert.equal(UNSAFE.test(menu), false, JSON.stringify(menu));
		assert.ok(menu.includes("<U+202E>"), JSON.stringify(menu));
		view.status(HOSTILE, `waiting on ${HOSTILE}`);
		assertInert(view.render(160).join("\n"), "status screen");
	});

	it("reaches the UI from MCP notifications without its terminal sequences (#4889)", async () => {
		const entries: McpServerEntry[] = [
			{ name: "remote", config: { url: "https://mcp.example.invalid/mcp" }, source: "test" },
			{
				name: "local",
				config: { command: process.execPath, args: [STDERR_FIXTURE, "fail", asciiJson(HOSTILE)] },
				source: "test",
			},
		];
		const notifications: string[] = [];
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createMcpExtension({
					loadConfig: () => ({ servers: entries, errors: [] }),
					credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
					createTransport: (entry, cwd, authProvider) =>
						entry.name === "remote"
							? Promise.reject(new Error(`HTTP 500: ${HOSTILE}`))
							: createDefaultTransport(entry, cwd, authProvider),
				}),
			],
		});
		cleanups.push(() => harness.cleanup());
		await harness.session.bindExtensions({
			mode: "print",
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		await vi.waitFor(() => assert.ok(notifications.some((message) => message.startsWith("MCP servers need"))), {
			timeout: 10_000,
		});
		await harness.session.prompt("/mcp");
		const attention = notifications.find((message) => message.startsWith("MCP servers need")) ?? "";
		const status = notifications.find((message) => message.startsWith("remote:")) ?? "";
		assertInert(attention, "attention notice");
		assertInert(status, "status notice");
		assert.match(status, /remote: failed[\s\S]*boom[\s\S]*local: failed[\s\S]*boom/u);
	});

	async function listServers(args: string[]): Promise<string> {
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-mcp-server-text-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		const toolsServer = join(agentDir, "tools-server.mjs");
		writeFileSync(
			toolsServer,
			`import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	const message = JSON.parse(line);
	if (!("id" in message)) continue;
	const result = message.method === "initialize"
		? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tools", version: "1.0.0" } }
		: { tools: [{ name: ${JSON.stringify(HOSTILE)}, inputSchema: { type: "object" } }] };
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
}
`,
		);
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					tools: { command: process.execPath, args: [toolsServer], toolExposure: { [HOSTILE]: "direct" } },
					local: { command: process.execPath, args: [STDERR_FIXTURE, "fail", asciiJson(HOSTILE)] },
				},
			}),
		);
		const lines: string[] = [];
		await runMcpCommand(args, {
			cwd: agentDir,
			agentDir,
			log: (line) => lines.push(line),
			error: (line) => lines.push(line),
		});
		return lines.join("\n");
	}

	it("reaches the terminal from `mcp list` without its terminal sequences (#4889)", async () => {
		const output = await listServers(["list"]);
		assert.equal(UNSAFE.test(output), false, JSON.stringify(output));
		assert.equal((output.match(/<U\+202E>txt/gu) ?? []).length, 2, output);
	});

	it("keeps server text exact in `mcp list --json`, with terminal controls escaped in the JSON text (#4889)", async () => {
		const output = await listServers(["list", "--json"]);
		assert.equal(
			/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(output.replaceAll("\n", "")),
			false,
			output,
		);
		const servers = (
			JSON.parse(output) as {
				servers: { name: string; tools: string[]; error?: string; toolExposure?: Record<string, string> }[];
			}
		).servers;
		const tools = servers.find((server) => server.name === "tools");
		const local = servers.find((server) => server.name === "local");
		assert.deepEqual(tools?.tools, [HOSTILE]);
		assert.deepEqual(tools?.toolExposure, { [HOSTILE]: "direct" });
		assert.ok(local?.error?.endsWith(`\n${HOSTILE}`), JSON.stringify(local?.error));
	});
});
