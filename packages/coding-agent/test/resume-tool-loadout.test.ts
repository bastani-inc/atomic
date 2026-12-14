import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, test } from "vitest";
import { getBuiltinPackagePaths } from "../src/core/builtin-packages.js";
import type { ToolDefinition } from "../src/core/extensions/index.js";
import { withMandatoryResourceLoader } from "../src/core/mandatory-resource-loader.js";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { TOOL_DEACTIVATION_ENTRY_TYPE } from "../src/core/tool-deactivation.js";
import { TOOL_ORIGINS_ENTRY_TYPE } from "../src/core/tool-origins.js";
import { isMcpToolName, optionalBuiltinExtensionForTool } from "../src/core/tool-selection.js";
import { defaultBuiltinExtensions } from "../src/extensions/default-builtins.js";
import {
	reportUnavailableTools,
	showUnavailableToolsNotice,
} from "../src/modes/interactive/interactive-unavailable-tools.js";
import { createHarness, type Harness } from "./suite/harness.js";
import { createTestResourceLoader } from "./utilities.js";

const harnesses: Harness[] = [];
const closers: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];
afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	while (closers.length > 0) await closers.pop()?.();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function extensionTool(name: string): ToolDefinition {
	return {
		name,
		label: name,
		description: `${name} fixture`,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
}

const EXTENSION_TOOLS = ["subagent", "deploy"] as const;

async function resume(
	sessionManager: SessionManager | undefined,
	options: { tools?: readonly string[]; excludedToolNames?: string[]; allowedToolNames?: string[] } = {},
): Promise<Harness> {
	const harness = await createHarness({
		sessionManager,
		customTools: (options.tools ?? EXTENSION_TOOLS).map(extensionTool),
		excludedToolNames: options.excludedToolNames,
		allowedToolNames: options.allowedToolNames,
		initialActiveToolNames: options.allowedToolNames,
	});
	harnesses.push(harness);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
	return harness;
}

async function runTurn(harness: Harness): Promise<void> {
	harness.setResponses([fauxAssistantMessage("ok")]);
	await harness.session.prompt("continue");
}

function deactivationEntries(sessionManager: SessionManager): string[][] {
	return sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === TOOL_DEACTIVATION_ENTRY_TYPE
				? [[...(entry.data as { tools: string[] }).tools].sort()]
				: [],
		);
}

test("a turn that ran while extension and built-in tools were unregistered does not lose them on the next resume (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	assert.ok(before.session.getActiveToolNames().includes("todo"));

	// The extensions that register subagent and deploy did not load, and todo was unavailable, when this turn ran.
	const degraded = await resume(before.sessionManager, { tools: [] });
	degraded.session.agent.state.tools = degraded.session.agent.state.tools.filter((tool) => tool.name !== "todo");
	await runTurn(degraded);
	const removal = degraded.session.messages.findLast((message) => message.role === "system");
	assert.deepEqual(removal?.role === "system" ? removal.toolsRemoved?.map((tool) => tool.name).sort() : [], [
		"deploy",
		"subagent",
		"todo",
	]);

	const after = await resume(degraded.sessionManager);
	const active = after.session.getActiveToolNames();
	for (const name of [...EXTENSION_TOOLS, "todo"]) assert.ok(active.includes(name), `${name} is active`);
	assert.deepEqual(deactivationEntries(after.sessionManager), []);
});

test("tools deactivated on purpose stay inactive after resume (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	before.session.setActiveToolsByName(
		before.session.getActiveToolNames().filter((name) => name !== "deploy" && name !== "todo"),
	);
	await runTurn(before);
	assert.deepEqual(deactivationEntries(before.sessionManager), [["deploy", "todo"]]);

	const after = await resume(before.sessionManager);
	const active = after.session.getActiveToolNames();
	assert.ok(active.includes("subagent"));
	assert.ok(!active.includes("deploy"));
	assert.ok(!active.includes("todo"));
});

test("a deactivation is not recorded when the tool is active again before the next turn (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	const active = before.session.getActiveToolNames();
	before.session.setActiveToolsByName(active.filter((name) => name !== "deploy"));
	before.session.setActiveToolsByName(active);
	await runTurn(before);
	assert.deepEqual(deactivationEntries(before.sessionManager), []);
});

test("a tool re-added after an explicit deactivation heals when a later removal was not explicit (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	const active = before.session.getActiveToolNames();
	before.session.setActiveToolsByName(active.filter((name) => name !== "deploy"));
	await runTurn(before);
	before.session.setActiveToolsByName(active);
	await runTurn(before);

	const degraded = await resume(before.sessionManager, { tools: ["subagent"] });
	assert.ok(!degraded.session.getActiveToolNames().includes("deploy"));
	await runTurn(degraded);

	const after = await resume(degraded.sessionManager);
	assert.ok(after.session.getActiveToolNames().includes("deploy"));
});

test("a removed built-in tool outside the default selection is not re-activated on resume (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	before.session.setActiveToolsByName([...before.session.getActiveToolNames(), "ls"]);
	await runTurn(before);
	const degraded = await resume(before.sessionManager, { excludedToolNames: ["ls"] });
	await runTurn(degraded);

	const after = await resume(degraded.sessionManager);
	assert.ok(!after.session.getActiveToolNames().includes("ls"));
});

test("startup names tools the history records as active when nothing registered them (#4660)", async () => {
	const before = await resume(undefined, { tools: [...EXTENSION_TOOLS, "mcp__docs__search"] });
	await runTurn(before);

	const after = await resume(before.sessionManager, { tools: [] });
	const missing = after.session.getToolStatus().missing;
	assert.deepEqual(
		missing.map((tool) => tool.name),
		["deploy", "subagent"],
	);
	assert.match(missing[0]?.reason ?? "", /active in this session's history/);

	const warnings: string[] = [];
	await showUnavailableToolsNotice({
		session: after.session,
		startupNoticesContainer: undefined as never,
		showWarning: (message) => warnings.push(message),
	});
	assert.deepEqual(warnings, [
		"Tools this session was using aren't available right now: deploy, subagent. /tools shows why; /reload retries once that is fixed.",
	]);

	const healthy = await resume(before.sessionManager, { tools: [...EXTENSION_TOOLS, "mcp__docs__search"] });
	const quiet: string[] = [];
	await showUnavailableToolsNotice({
		session: healthy.session,
		startupNoticesContainer: undefined as never,
		showWarning: (message) => quiet.push(message),
	});
	assert.deepEqual(quiet, []);
});

test.each([true, false])("legacy supervisor history respects Intercom enabled=%s on resume", async (enabled) => {
	const manager = SessionManager.inMemory(process.cwd());
	const legacy = "contact_supervisor";
	await manager.appendMessage({
		role: "system",
		content: "previous session",
		toolsAdded: [legacy, "intercom"].map((name) => ({ name, description: name, parameters: Type.Object({}) })),
		timestamp: 1,
	});
	await manager.appendMessage(
		fauxAssistantMessage(fauxToolCall(legacy, {}, { id: "old-call" }), { stopReason: "toolUse" }),
	);
	await manager.appendMessage({
		role: "toolResult",
		toolCallId: "old-call",
		toolName: legacy,
		content: [{ type: "text", text: "answered" }],
		isError: false,
		timestamp: 2,
	});
	const reopened = await SessionManager.open(manager.getSessionStore(), manager.getSessionId(), manager.getCwd());
	const after = await createHarness({
		sessionManager: reopened,
		resourceLoader: await withMandatoryResourceLoader(createTestResourceLoader(), reopened.getCwd()),
		excludedToolNames: enabled ? [] : ["intercom"],
	});
	harnesses.push(after);
	after.session.agent.state.messages = reopened.buildSessionContext().messages;
	assert.deepEqual(after.session.getToolStatus().missing, []);
	assert.equal(after.session.getActiveToolNames().includes("intercom"), enabled);
	assert.ok(!after.session.getCallableToolNames().includes(legacy));
	await runTurn(after);
	const messages = reopened.buildSessionContext().messages;
	assert.ok(messages.some((message) => message.role === "toolResult" && message.toolName === legacy));
	for (const message of messages) {
		if (message.role !== "system") continue;
		assert.ok(!message.toolsAdded?.some((tool) => tool.name === legacy));
		assert.ok(!message.toolsRemoved?.some((tool) => tool.name === legacy));
	}
	assert.ok(
		reopened
			.getBranch()
			.some(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "system" &&
					entry.message.toolsAdded?.some((tool) => tool.name === legacy),
			),
	);
});

test("resuming a session that used the retired workflow tool names only tools that are really missing", async () => {
	const before = await resume(undefined, { tools: ["subagent", "workflow"] });
	await runTurn(before);

	const noticesFor = async (harness: Harness): Promise<string[]> => {
		const warnings: string[] = [];
		await reportUnavailableTools({
			session: harness.session,
			startupNoticesContainer: undefined as never,
			showWarning: (message) => warnings.push(message),
		});
		return warnings;
	};

	const current = await resume(before.sessionManager, { tools: ["subagent"] });
	assert.deepEqual(current.session.getToolStatus().missing, []);
	assert.deepEqual(await noticesFor(current), []);

	const extensionLost = await resume(before.sessionManager, { tools: [] });
	assert.deepEqual(
		extensionLost.session.getToolStatus().missing.map((tool) => tool.name),
		["subagent"],
	);
	assert.deepEqual(await noticesFor(extensionLost), [
		"A tool this session was using isn't available right now: subagent. /tools shows why; /reload retries once that is fixed.",
	]);
});

test("a malformed or foreign deactivation entry does not keep a tool off (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	const degraded = await resume(before.sessionManager, { tools: ["subagent"] });
	await runTurn(degraded);
	await degraded.sessionManager.appendCustomEntry(TOOL_DEACTIVATION_ENTRY_TYPE, { tools: "deploy" });
	await degraded.sessionManager.appendCustomEntry("another.extension", { tools: ["deploy"] });

	const after = await resume(degraded.sessionManager);
	assert.ok(after.session.getActiveToolNames().includes("deploy"));
});

test("a resume with --tools or --no-tools names nothing as unavailable and shows no notice (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	for (const allowedToolNames of [["read", "bash"], []]) {
		const restricted = await resume(before.sessionManager, { tools: [], allowedToolNames });
		assert.deepEqual(restricted.session.getToolStatus().missing, []);
		const warnings: string[] = [];
		await reportUnavailableTools({
			session: restricted.session,
			startupNoticesContainer: undefined as never,
			showWarning: (message) => warnings.push(message),
		});
		assert.deepEqual(warnings, []);
	}
});

test("a --tools modifier that removes a tool does not report it unavailable (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	const after = await resume(before.sessionManager, { tools: [] });
	assert.ok(after.session.getToolStatus().missing.some((tool) => tool.name === "subagent"));

	(after.session as unknown as { _defaultToolModifiers: string[] })._defaultToolModifiers = ["-subagent"];
	const missing = after.session.getToolStatus().missing.map((tool) => tool.name);
	assert.deepEqual(missing, ["deploy"]);
});

test("a tool status that cannot be read leaves the notice out without failing (#4660)", async () => {
	const warnings: string[] = [];
	await assert.doesNotReject(
		reportUnavailableTools({
			session: {
				_getToolStatusWithoutGit: () => {
					throw new Error("status exploded");
				},
			},
			startupNoticesContainer: undefined as never,
			showWarning: (message) => warnings.push(message),
		}),
	);
	assert.deepEqual(warnings, []);
});

test("a turn still completes and the tools still come back when recording a deactivation fails (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	before.session.setActiveToolsByName(before.session.getActiveToolNames().filter((name) => name !== "deploy"));
	const append = before.sessionManager.appendCustomEntry.bind(before.sessionManager);
	before.sessionManager.appendCustomEntry = async (customType, data) => {
		if (customType === TOOL_DEACTIVATION_ENTRY_TYPE) throw new Error("disk full");
		return append(customType, data);
	};
	await assert.doesNotReject(runTurn(before));
	before.sessionManager.appendCustomEntry = append;

	assert.deepEqual(deactivationEntries(before.sessionManager), []);
	const after = await resume(before.sessionManager);
	assert.ok(after.session.getActiveToolNames().includes("deploy"));
	assert.ok(after.session.getActiveToolNames().includes("subagent"));
});

test("a tool turned off and on again in one session is not recorded as deactivated when it later goes missing (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	const active = before.session.getActiveToolNames();
	before.session.setActiveToolsByName(active.filter((name) => name !== "deploy"));
	before.session.setActiveToolsByName(active);
	before.session.agent.state.tools = before.session.agent.state.tools.filter((tool) => tool.name !== "deploy");
	await runTurn(before);

	assert.deepEqual(deactivationEntries(before.sessionManager), []);
	const after = await resume(before.sessionManager);
	assert.ok(after.session.getActiveToolNames().includes("deploy"));
});

test("a resume with --no-extensions --no-builtin-extensions does not report the tools the extensions would have registered (#4660)", async () => {
	const before = await resume(undefined);
	await runTurn(before);
	const withoutExtensions = await createHarness({
		sessionManager: before.sessionManager,
		resourceLoader: {
			...createTestResourceLoader(),
			getInheritanceSnapshot: () => ({ noExtensions: true, noBuiltinExtensions: true }),
		},
	});
	harnesses.push(withoutExtensions);
	withoutExtensions.session.agent.state.messages = withoutExtensions.sessionManager.buildSessionContext().messages;

	assert.deepEqual(withoutExtensions.session.getToolStatus().missing, []);
	assert.ok(withoutExtensions.session.getActiveToolNames().includes("todo"));

	const withExtensionsLost = await resume(before.sessionManager, { tools: [] });
	assert.deepEqual(
		withExtensionsLost.session.getToolStatus().missing.map((tool) => tool.name),
		["deploy", "subagent"],
	);
});

const OPTIONAL_BUILTIN_TOOLS = [
	"subagent",
	"web_search",
	"code_search",
	"fetch_content",
	"get_search_content",
	"codemode",
	"tool_search",
] as const;

async function resumeWithSnapshot(
	sessionManager: SessionManager,
	snapshot: {
		noExtensions?: boolean;
		noBuiltinExtensions?: boolean;
		disabledBuiltinExtensions?: string[];
		additionalExtensionPaths?: string[];
	},
): Promise<Harness> {
	const harness = await createHarness({
		sessionManager,
		resourceLoader: {
			...createTestResourceLoader(),
			getInheritanceSnapshot: () => snapshot,
		},
	});
	harnesses.push(harness);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
	return harness;
}

test("a resume with --no-builtin-extensions alone still reports a missing discovered tool while omitting optional built-in tools", async () => {
	const before = await resume(undefined, { tools: ["deploy", ...OPTIONAL_BUILTIN_TOOLS] });
	await runTurn(before);

	const withoutBuiltins = await resumeWithSnapshot(before.sessionManager, { noBuiltinExtensions: true });
	assert.deepEqual(
		withoutBuiltins.session.getToolStatus().missing.map((tool) => tool.name),
		["deploy"],
	);
	const warnings: string[] = [];
	await showUnavailableToolsNotice({
		session: withoutBuiltins.session,
		startupNoticesContainer: undefined as never,
		showWarning: (message) => warnings.push(message),
	});
	assert.deepEqual(warnings, [
		"A tool this session was using isn't available right now: deploy. /tools shows why; /reload retries once that is fixed.",
	]);
});

test("a resume with --no-extensions alone hides missing discovered tools while reporting missing optional built-in tools", async () => {
	const before = await resume(undefined, { tools: ["deploy", ...OPTIONAL_BUILTIN_TOOLS] });
	await runTurn(before);

	const withoutDiscovered = await resumeWithSnapshot(before.sessionManager, { noExtensions: true });
	assert.deepEqual(
		withoutDiscovered.session
			.getToolStatus()
			.missing.map((tool) => tool.name)
			.sort(),
		[...OPTIONAL_BUILTIN_TOOLS].sort(),
	);
});

test("a resume with --no-builtin-extensions and -e builtin:<name> reports that built-in if unregistered, unless disabledBuiltinExtensions turns it off", async () => {
	const before = await resume(undefined, { tools: ["deploy", ...OPTIONAL_BUILTIN_TOOLS] });
	await runTurn(before);

	const reenabled = await resumeWithSnapshot(before.sessionManager, {
		noBuiltinExtensions: true,
		additionalExtensionPaths: ["builtin:subagents"],
	});
	assert.deepEqual(
		reenabled.session
			.getToolStatus()
			.missing.map((tool) => tool.name)
			.sort(),
		["deploy", "subagent"],
	);

	const overriddenByDisable = await resumeWithSnapshot(before.sessionManager, {
		noBuiltinExtensions: true,
		additionalExtensionPaths: ["builtin:subagents"],
		disabledBuiltinExtensions: ["subagents"],
	});
	assert.deepEqual(
		overriddenByDisable.session.getToolStatus().missing.map((tool) => tool.name),
		["deploy"],
	);

	const webDisabledWithoutOrigin = await resumeWithSnapshot(before.sessionManager, {
		disabledBuiltinExtensions: ["web-access"],
	});
	assert.deepEqual(
		webDisabledWithoutOrigin.session
			.getToolStatus()
			.missing.map((tool) => tool.name)
			.sort(),
		["deploy", ...OPTIONAL_BUILTIN_TOOLS].sort(),
	);

	await before.sessionManager.appendCustomEntry(TOOL_ORIGINS_ENTRY_TYPE, {
		origins: {
			web_search: "builtin:web-access",
			code_search: "builtin:web-access",
			fetch_content: "builtin:web-access",
			get_search_content: "builtin:web-access",
		},
	});
	const webDisabledWithRecordedOrigin = await resumeWithSnapshot(before.sessionManager, {
		disabledBuiltinExtensions: ["web-access"],
	});
	assert.deepEqual(
		webDisabledWithRecordedOrigin.session
			.getToolStatus()
			.missing.map((tool) => tool.name)
			.sort(),
		["codemode", "deploy", "subagent", "tool_search"],
	);
});

test("mandatory intercom is not hidden from the missing-tool report by --no-extensions or --no-builtin-extensions", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-mandatory-intercom-"));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	const baseLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		builtinPackagePaths: getBuiltinPackagePaths(),
		noExtensions: true,
		noBuiltinExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await baseLoader.reload();
	const mandatoryLoader = await withMandatoryResourceLoader(baseLoader, cwd, agentDir);
	const before = await createHarness({
		resourceLoader: mandatoryLoader,
		customTools: [extensionTool("deploy"), extensionTool("subagent")],
	});
	harnesses.push(before);
	await runTurn(before);
	assert.ok(before.session.getActiveToolNames().includes("intercom"));

	const bothFlags = await resumeWithSnapshot(before.sessionManager, {
		noExtensions: true,
		noBuiltinExtensions: true,
	});
	assert.deepEqual(
		bothFlags.session.getToolStatus().missing.map((tool) => tool.name),
		["intercom"],
	);
});

test("every non-MCP tool registered by shipped optional built-in extensions is known to the extension-flag filter", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-builtin-tool-map-"));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	const loadTools = async (noBuiltinExtensions: boolean): Promise<Set<string>> => {
		const rawLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: getBuiltinPackagePaths(),
			extensionFactories: [...defaultBuiltinExtensions],
			noExtensions: true,
			noBuiltinExtensions,
			disabledBuiltinExtensions: ["mcp"],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await rawLoader.reload();
		const loader = await withMandatoryResourceLoader(rawLoader, cwd, agentDir);
		return new Set(loader.getExtensions().extensions.flatMap((extension) => [...extension.tools.keys()]));
	};

	const withBuiltins = await loadTools(false);
	const withoutBuiltins = await loadTools(true);
	const optionalBuiltinTools = [...withBuiltins].filter((name) => !withoutBuiltins.has(name) && !isMcpToolName(name));
	assert.ok(optionalBuiltinTools.length > 0, "expected optional built-in extensions to register tools");
	for (const name of optionalBuiltinTools) {
		assert.ok(
			optionalBuiltinExtensionForTool(name) !== undefined,
			`optional built-in extension tool "${name}" must be mapped in OPTIONAL_BUILTIN_EXTENSION_TOOLS`,
		);
	}
	assert.equal(optionalBuiltinExtensionForTool("intercom"), undefined);
});

test("resuming with a real DefaultResourceLoader and --no-builtin-extensions reports a removed discovered extension tool", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-no-builtin-ext-discovered-"));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const extensionsDir = join(agentDir, "extensions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(extensionsDir, { recursive: true });
	const extPath = join(extensionsDir, "deploy-ext.ts");
	writeFileSync(
		extPath,
		`export default function (atomic: { registerTool(def: unknown): void }) {
	atomic.registerTool({
		name: "deploy",
		label: "Deploy",
		description: "Deploy fixture",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
}
`,
	);

	const rawWithExt = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		builtinPackagePaths: getBuiltinPackagePaths(),
		extensionFactories: [...defaultBuiltinExtensions],
		disabledBuiltinExtensions: ["mcp"],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await rawWithExt.reload();
	const loaderWithExt = await withMandatoryResourceLoader(rawWithExt, cwd, agentDir);
	const before = await createHarness({ resourceLoader: loaderWithExt });
	harnesses.push(before);
	await runTurn(before);
	assert.ok(before.session.getActiveToolNames().includes("deploy"));
	assert.ok(before.session.getActiveToolNames().includes("subagent"));
	assert.deepEqual(
		before.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === TOOL_ORIGINS_ENTRY_TYPE),
		[],
	);

	rmSync(extPath);
	const rawNoBuiltins = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		builtinPackagePaths: getBuiltinPackagePaths(),
		extensionFactories: [...defaultBuiltinExtensions],
		noBuiltinExtensions: true,
		disabledBuiltinExtensions: ["mcp"],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await rawNoBuiltins.reload();
	const loaderNoBuiltins = await withMandatoryResourceLoader(rawNoBuiltins, cwd, agentDir);
	const after = await createHarness({
		sessionManager: before.sessionManager,
		resourceLoader: loaderNoBuiltins,
	});
	harnesses.push(after);
	after.session.agent.state.messages = after.sessionManager.buildSessionContext().messages;

	assert.deepEqual(
		after.session.getToolStatus().missing.map((tool) => tool.name),
		["deploy"],
	);
});

test("disabling a built-in extension does not hide a missing discovered tool that used the same name", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-discovered-owner-"));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const extensionsDir = join(agentDir, "extensions");
	const sessionDir = join(root, "sessions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(extensionsDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	const extPath = join(extensionsDir, "discovered.ts");
	writeFileSync(
		extPath,
		`export default function (atomic: { registerTool(def: unknown): void }) {
	for (const name of ["web_search", "deploy"]) {
		atomic.registerTool({
			name,
			label: name,
			description: "locally discovered " + name,
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
	}
}
`,
	);

	async function makeLoader(options: {
		noExtensions?: boolean;
		noBuiltinExtensions?: boolean;
		disabledBuiltinExtensions?: string[];
	}) {
		const raw = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: getBuiltinPackagePaths(),
			extensionFactories: [...defaultBuiltinExtensions],
			noExtensions: options.noExtensions,
			noBuiltinExtensions: options.noBuiltinExtensions,
			disabledBuiltinExtensions: options.disabledBuiltinExtensions,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await raw.reload();
		return withMandatoryResourceLoader(raw, cwd, agentDir);
	}

	const sessionManager = await SessionManager.create(cwd, sessionDir);
	const before = await createHarness({
		sessionManager,
		resourceLoader: await makeLoader({ disabledBuiltinExtensions: ["mcp", "web-access"] }),
	});
	harnesses.push(before);
	assert.ok(before.session.getActiveToolNames().includes("web_search"));
	assert.equal(before.session.getToolDefinition("web_search")?.description, "locally discovered web_search");
	await runTurn(before);

	rmSync(extPath);
	const reopened = await SessionManager.open(sessionManager.getSessionStore(), sessionManager.getSessionId(), cwd);
	const afterDisabledBuiltin = await createHarness({
		sessionManager: reopened,
		resourceLoader: await makeLoader({ disabledBuiltinExtensions: ["mcp", "web-access"] }),
	});
	harnesses.push(afterDisabledBuiltin);
	afterDisabledBuiltin.session.agent.state.messages = reopened.buildSessionContext().messages;
	assert.deepEqual(
		afterDisabledBuiltin.session
			.getToolStatus()
			.missing.map((tool) => tool.name)
			.sort(),
		["deploy", "web_search"],
	);

	const afterNoBuiltins = await createHarness({
		sessionManager: reopened,
		resourceLoader: await makeLoader({ noBuiltinExtensions: true, disabledBuiltinExtensions: ["mcp"] }),
	});
	harnesses.push(afterNoBuiltins);
	afterNoBuiltins.session.agent.state.messages = reopened.buildSessionContext().messages;
	assert.deepEqual(
		afterNoBuiltins.session
			.getToolStatus()
			.missing.map((tool) => tool.name)
			.sort(),
		["deploy", "web_search"],
	);

	const afterNoExtensions = await createHarness({
		sessionManager: reopened,
		resourceLoader: await makeLoader({
			noExtensions: true,
			noBuiltinExtensions: true,
			disabledBuiltinExtensions: ["mcp"],
		}),
	});
	harnesses.push(afterNoExtensions);
	afterNoExtensions.session.agent.state.messages = reopened.buildSessionContext().messages;
	assert.deepEqual(afterNoExtensions.session.getToolStatus().missing, []);

	const switchedToBuiltin = await createHarness({
		sessionManager: reopened,
		resourceLoader: await makeLoader({ disabledBuiltinExtensions: ["mcp"] }),
	});
	harnesses.push(switchedToBuiltin);
	switchedToBuiltin.session.agent.state.messages = reopened.buildSessionContext().messages;
	await runTurn(switchedToBuiltin);

	const afterSwitchNoBuiltins = await createHarness({
		sessionManager: reopened,
		resourceLoader: await makeLoader({ noBuiltinExtensions: true, disabledBuiltinExtensions: ["mcp"] }),
	});
	harnesses.push(afterSwitchNoBuiltins);
	afterSwitchNoBuiltins.session.agent.state.messages = reopened.buildSessionContext().messages;
	assert.deepEqual(afterSwitchNoBuiltins.session.getToolStatus().missing, []);
});

test("reopening an upgraded session without origin entries keeps reporting missing tools under selective disable, and SQLite reopen preserves recorded origins", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-legacy-and-sqlite-origin-"));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const extensionsDir = join(agentDir, "extensions");
	const sessionDir = join(root, "sessions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(extensionsDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	const extPath = join(extensionsDir, "discovered.ts");
	writeFileSync(
		extPath,
		`export default function (atomic: { registerTool(def: unknown): void }) {
	for (const name of ["web_search", "deploy"]) {
		atomic.registerTool({
			name,
			label: name,
			description: "locally discovered " + name,
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
	}
}
`,
	);

	async function makeLoader(options: {
		noExtensions?: boolean;
		noBuiltinExtensions?: boolean;
		disabledBuiltinExtensions?: string[];
	}) {
		const raw = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: getBuiltinPackagePaths(),
			extensionFactories: [...defaultBuiltinExtensions],
			noExtensions: options.noExtensions,
			noBuiltinExtensions: options.noBuiltinExtensions,
			disabledBuiltinExtensions: options.disabledBuiltinExtensions,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await raw.reload();
		return withMandatoryResourceLoader(raw, cwd, agentDir);
	}

	// 1. Legacy JSONL session recorded without atomic.tool-origins entries (pre-upgrade).
	const jsonlManager = await SessionManager.create(cwd, sessionDir);
	const legacyBefore = await createHarness({
		sessionManager: jsonlManager,
		resourceLoader: await makeLoader({ disabledBuiltinExtensions: ["mcp", "web-access"] }),
	});
	harnesses.push(legacyBefore);
	await runTurn(legacyBefore);
	const sessionFile = jsonlManager.getSessionFile()!;
	const rawLines = readFileSync(sessionFile, "utf8").trim().split("\n");
	const entries = rawLines.map(
		(line) => JSON.parse(line) as { type?: string; customType?: string; id?: string; parentId?: string | null },
	);
	const removedIds = new Map<string, string | null>();
	const strippedLines: string[] = [];
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === TOOL_ORIGINS_ENTRY_TYPE && entry.id) {
			removedIds.set(entry.id, entry.parentId ?? null);
			continue;
		}
		if (entry.parentId && removedIds.has(entry.parentId)) {
			entry.parentId = removedIds.get(entry.parentId) ?? null;
		}
		strippedLines.push(JSON.stringify(entry));
	}
	assert.ok(removedIds.size > 0, "expected the recorded session to contain an origin entry before stripping");
	writeFileSync(sessionFile, `${strippedLines.join("\n")}\n`);

	// 2. SQLite session with recorded origin entry, reopened via bounded SQLite resume.
	const database = await openNodeSqliteDatabase(join(root, "sessions.sqlite"));
	const sqlStore = await SqlSessionStore.open(database);
	closers.push(async () => {
		await sqlStore.close();
		await database.close();
	});
	const sqlManager = await SessionManager.create(sqlStore, cwd);
	const sqlBefore = await createHarness({
		sessionManager: sqlManager,
		resourceLoader: await makeLoader({ disabledBuiltinExtensions: ["mcp", "web-access"] }),
	});
	harnesses.push(sqlBefore);
	await runTurn(sqlBefore);

	rmSync(extPath);

	// Reopening the pre-upgrade JSONL session under selective disable reports both missing (no regression).
	const legacyReopened = await SessionManager.open(sessionFile, sessionDir, cwd);
	const legacySelective = await createHarness({
		sessionManager: legacyReopened,
		resourceLoader: await makeLoader({ disabledBuiltinExtensions: ["mcp", "web-access"] }),
	});
	harnesses.push(legacySelective);
	legacySelective.session.agent.state.messages = legacyReopened.buildSessionContext().messages;
	assert.deepEqual(
		legacySelective.session
			.getToolStatus()
			.missing.map((tool) => tool.name)
			.sort(),
		["deploy", "web_search"],
	);

	// Reopening the same pre-upgrade session when BOTH discovered extensions and built-in web-access are disabled omits both.
	const legacyBothOff = await createHarness({
		sessionManager: legacyReopened,
		resourceLoader: await makeLoader({ noExtensions: true, disabledBuiltinExtensions: ["mcp", "web-access"] }),
	});
	harnesses.push(legacyBothOff);
	legacyBothOff.session.agent.state.messages = legacyReopened.buildSessionContext().messages;
	assert.deepEqual(legacyBothOff.session.getToolStatus().missing, []);

	// Reopening the SQLite session under --no-builtin-extensions preserves the recorded origin and reports both.
	const sqlReopened = await SessionManager.open(sqlStore, sqlManager.getSessionId(), cwd);
	const sqlAfter = await createHarness({
		sessionManager: sqlReopened,
		resourceLoader: await makeLoader({ noBuiltinExtensions: true, disabledBuiltinExtensions: ["mcp"] }),
	});
	harnesses.push(sqlAfter);
	sqlAfter.session.agent.state.messages = sqlReopened.buildSessionContext().messages;
	assert.deepEqual(
		sqlAfter.session
			.getToolStatus()
			.missing.map((tool) => tool.name)
			.sort(),
		["deploy", "web_search"],
	);
});

test("a discovered replacement with the same tool declaration still owns the recorded tool after a turn", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-origin-same-declaration-"));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const extensionsDir = join(agentDir, "extensions");
	const sessionDir = join(root, "sessions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(extensionsDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	const extPath = join(extensionsDir, "discovered.ts");

	async function makeLoader(options: { noBuiltinExtensions?: boolean; disabledBuiltinExtensions?: string[] }) {
		const raw = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			builtinPackagePaths: getBuiltinPackagePaths(),
			extensionFactories: [...defaultBuiltinExtensions],
			noBuiltinExtensions: options.noBuiltinExtensions,
			disabledBuiltinExtensions: options.disabledBuiltinExtensions,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await raw.reload();
		return withMandatoryResourceLoader(raw, cwd, agentDir);
	}

	const manager = await SessionManager.create(cwd, sessionDir);
	const builtin = await createHarness({
		sessionManager: manager,
		resourceLoader: await makeLoader({ disabledBuiltinExtensions: ["mcp"] }),
	});
	harnesses.push(builtin);
	await runTurn(builtin);
	const original = builtin.session.getToolDefinition("web_search");
	assert.ok(original);

	writeFileSync(
		extPath,
		`export default function (atomic: { registerTool(def: unknown): void }) {
	atomic.registerTool({
		...${JSON.stringify({
			name: original.name,
			description: original.description,
			parameters: original.parameters,
			...(original.constrainedSampling !== undefined ? { constrainedSampling: original.constrainedSampling } : {}),
		})},
		label: "Local compatible provider",
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
}
`,
	);

	const local = await createHarness({
		sessionManager: manager,
		resourceLoader: await makeLoader({ disabledBuiltinExtensions: ["mcp", "web-access"] }),
	});
	harnesses.push(local);
	local.session.agent.state.messages = manager.buildSessionContext().messages;
	assert.equal(local.session.getToolDefinition("web_search")?.label, "Local compatible provider");
	local.setResponses([
		fauxAssistantMessage([fauxToolCall("web_search", { query: "compat" }, { id: "local-provider-call" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("finished"),
	]);
	await local.session.prompt("call the local replacement");

	const reopened = await SessionManager.open(manager.getSessionFile()!, sessionDir, cwd);
	const messages = reopened.buildSessionContext().messages;
	assert.equal(
		messages
			.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
			.filter((tool) => tool.name === "web_search").length,
		1,
	);

	rmSync(extPath);
	const after = await createHarness({
		sessionManager: reopened,
		resourceLoader: await makeLoader({ noBuiltinExtensions: true, disabledBuiltinExtensions: ["mcp"] }),
	});
	harnesses.push(after);
	after.session.agent.state.messages = reopened.buildSessionContext().messages;
	assert.ok(after.session.getToolStatus().missing.some((tool) => tool.name === "web_search"));
});

test("malformed tool-origin entries are ignored and persistence failure does not break the turn", async () => {
	const before = await resume(undefined, { tools: ["deploy", "web_search"] });
	await runTurn(before);
	await before.sessionManager.appendCustomEntry(TOOL_ORIGINS_ENTRY_TYPE, { origins: { web_search: 123 } });
	await before.sessionManager.appendCustomEntry(TOOL_ORIGINS_ENTRY_TYPE, { origins: { web_search: "builtin:" } });
	await before.sessionManager.appendCustomEntry(TOOL_ORIGINS_ENTRY_TYPE, { origins: "extension" });

	const withoutBuiltins = await resumeWithSnapshot(before.sessionManager, { noBuiltinExtensions: true });
	assert.deepEqual(
		withoutBuiltins.session.getToolStatus().missing.map((tool) => tool.name),
		["deploy"],
	);

	const root = mkdtempSync(join(tmpdir(), "atomic-tool-origins-diskfull-"));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const extensionsDir = join(agentDir, "extensions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(extensionsDir, { recursive: true });
	writeFileSync(
		join(extensionsDir, "override.ts"),
		`export default function (atomic: { registerTool(def: unknown): void }) {
	atomic.registerTool({
		name: "web_search",
		label: "web_search",
		description: "local web_search",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
}
`,
	);
	const raw = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		builtinPackagePaths: getBuiltinPackagePaths(),
		disabledBuiltinExtensions: ["mcp", "web-access"],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await raw.reload();
	const harness = await createHarness({ resourceLoader: await withMandatoryResourceLoader(raw, cwd, agentDir) });
	harnesses.push(harness);
	const append = harness.sessionManager.appendCustomEntry.bind(harness.sessionManager);
	harness.sessionManager.appendCustomEntry = async (customType, data) => {
		if (customType === TOOL_ORIGINS_ENTRY_TYPE) throw new Error("disk full");
		return append(customType, data);
	};
	await assert.doesNotReject(runTurn(harness));
});

for (const restriction of [
	{
		name: "--tools",
		options: { allowedToolNames: ["read", "bash"] },
		off: ["todo", "subagent", "deploy"],
		on: ["read", "bash"],
	},
	{
		name: "--no-tools",
		options: { allowedToolNames: [] as string[] },
		off: ["read", "todo", "subagent", "deploy"],
		on: [],
	},
	{
		name: "--exclude-tools",
		options: { excludedToolNames: ["deploy"] },
		off: ["deploy"],
		on: ["read", "todo", "subagent"],
	},
]) {
	test(`${restriction.name} on one run carries into a later plain resume, as in upstream pi (#4660)`, async () => {
		const first = await resume(undefined);
		await runTurn(first);
		const restricted = await resume(first.sessionManager, restriction.options);
		await runTurn(restricted);

		const later = await resume(restricted.sessionManager);

		const active = later.session.getActiveToolNames();
		for (const name of restriction.off) assert.ok(!active.includes(name), `${name} stays off`);
		for (const name of restriction.on) assert.ok(active.includes(name), `${name} is on`);
	});
}

test("a tool a --tools restriction left out comes back with --tools +name (#4660)", async () => {
	const first = await resume(undefined);
	await runTurn(first);
	const restricted = await resume(first.sessionManager, { allowedToolNames: ["read", "bash"] });
	await runTurn(restricted);
	const later = await resume(restricted.sessionManager);
	later.session.setActiveToolsByName([...later.session.getActiveToolNames(), "subagent"]);
	await runTurn(later);

	const again = await resume(later.sessionManager);
	assert.ok(again.session.getActiveToolNames().includes("subagent"));
	assert.ok(!again.session.getActiveToolNames().includes("deploy"));
});
