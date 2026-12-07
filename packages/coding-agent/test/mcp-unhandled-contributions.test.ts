import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import type { ExtensionAPI, ExtensionError } from "../src/core/extensions/index.js";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { isSyntheticPath } from "../src/core/source-info.js";

const NO_BUILTINS = { subagents: false, mcp: false, "web-access": false, intercom: false } as const;

it("reports unhandled MCP servers once per name at startup, reload and later registration", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "atomic-unhandled-mcp-"));
	const agentDir = join(cwd, "agent");
	const settingsManager = SettingsManager.inMemory();
	const errors: ExtensionError[] = [];
	let api: ExtensionAPI | undefined;
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noBuiltinExtensions: true,
		disabledBuiltinExtensions: ["mcp"],
		extensionFactories: [
			{
				name: "registrar",
				factory: (atomic) => {
					api = atomic;
					atomic.registerMcpServer("initial", { url: "https://initial.test/mcp" });
					atomic.on("session_start", () =>
						atomic.registerMcpServer("startup", { url: "https://startup.test/mcp" }),
					);
				},
			},
		],
	});
	try {
		await resourceLoader.reload();
		const { session, extensionsResult } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader,
			builtins: NO_BUILTINS,
			sessionManager: SessionManager.inMemory(cwd),
			extensionBindings: { onError: (error) => errors.push(error) },
		});
		try {
			assert.deepEqual(
				extensionsResult.extensions.map((extension) => extension.path).filter((path) => !isSyntheticPath(path)),
				[],
			);
			assert.ok(api);
			assert.deepEqual(
				api.getMcpServerContributions!().map((server) => server.name),
				["initial", "startup"],
			);
			assert.deepEqual(
				errors.map((error) => error.event),
				["register_mcp_server", "register_mcp_server"],
			);
			assert.ok(errors.every((error) => error.extensionPath === "<inline:registrar>"));
			assert.match(
				errors[0].error,
				/MCP server "initial" is registered, but no loaded extension connects MCP servers/,
			);
			api!.registerMcpServer("later", { url: "https://later.test/mcp" });
			api!.registerMcpServer("later", { url: "https://replacement.test/mcp" });
			assert.equal(errors.length, 3);
			assert.match(errors[2].error, /MCP server "later"/);
			await session.bindExtensions({});
			assert.equal(errors.length, 3);
			await session.reload();
			assert.equal(errors.length, 5);
			assert.match(errors[3].error, /MCP server "initial"/);
			assert.match(errors[4].error, /MCP server "startup"/);
			api!.registerMcpServer("after-reload", { url: "https://reload.test/mcp" });
			assert.equal(errors.length, 6);
		} finally {
			await session.dispose();
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("suppresses MCP contribution warnings when an extension subscribes during startup", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "atomic-consumed-mcp-"));
	const agentDir = join(cwd, "agent");
	const settingsManager = SettingsManager.inMemory();
	const errors: ExtensionError[] = [];
	const snapshots: string[][] = [];
	let api: ExtensionAPI | undefined;
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noBuiltinExtensions: true,
		disabledBuiltinExtensions: ["mcp"],
		extensionFactories: [
			{
				name: "registrar",
				factory: (atomic) => {
					api = atomic;
					atomic.registerMcpServer("initial", { url: "https://initial.test/mcp" });
				},
			},
			{
				name: "consumer",
				factory: (atomic) => {
					atomic.on("session_start", () => {
						const consume = () =>
							snapshots.push(atomic.getMcpServerContributions!().map((server) => server.name));
						consume();
						atomic.onMcpServerContributionsChanged!(consume);
					});
				},
			},
		],
	});
	try {
		await resourceLoader.reload();
		const { session, extensionsResult } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader,
			builtins: NO_BUILTINS,
			sessionManager: SessionManager.inMemory(cwd),
			extensionBindings: { onError: (error) => errors.push(error) },
		});
		try {
			assert.deepEqual(
				extensionsResult.extensions.map((extension) => extension.path).filter((path) => !isSyntheticPath(path)),
				[],
			);
			assert.deepEqual(snapshots, [["initial"]]);
			api!.registerMcpServer("later", { url: "https://later.test/mcp" });
			await session.extensionRunner.drainWork();
			assert.deepEqual(snapshots, [["initial"], ["initial", "later"]]);
			assert.deepEqual(errors, []);
			await session.reload();
			api!.registerMcpServer("after-reload", { url: "https://reload.test/mcp" });
			await session.extensionRunner.drainWork();
			assert.deepEqual(snapshots.slice(2), [["initial"], ["initial", "after-reload"]]);
			assert.deepEqual(errors, []);
		} finally {
			await session.dispose();
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
