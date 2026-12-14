import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import intercomEagerFactory from "../../../packages/intercom/index.js";
import intercomHeavyFactory from "../../../packages/intercom/index-heavy.js";
import type { ReleasedReplyFormatRequest } from "../../intercom/released-reply-format.js";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { getMandatoryBuiltinExtensionPaths } from "../src/core/builtin-packages.ts";
import { createEventBus } from "../src/core/event-bus.js";
import { createLazyBuiltinFactory, hasLazyBuiltinSpec } from "../src/core/extensions/lazy-builtin.js";
import { intercomLazyBuiltinSpec } from "../src/core/extensions/lazy-builtins/intercom.js";
import { loadExtensionFromFactory, loadExtensions } from "../src/core/extensions/loader.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader-runtime.ts";
import { extensionLoaderTestHooks } from "../src/core/extensions/loader-virtual-modules.js";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Binds an extension to a runner, as a session does, and records the names it gives the session. */
function startRunner(
	ext: Awaited<ReturnType<typeof loadExtensionFromFactory>>,
	runtime: ReturnType<typeof createExtensionRuntime>,
	dir: string,
	options: { subagentPolicy?: unknown; sessionNames?: string[] } = {},
): ExtensionRunner {
	const runner = new ExtensionRunner(
		[ext],
		runtime,
		dir,
		SessionManager.inMemory(dir),
		new ModelRegistry(AuthStorage.inMemory()),
		undefined,
		options.subagentPolicy as never,
	);
	runner.bindCore(
		{
			sendMessage: () => {},
			sendMessages: () => {},
			sendUserMessage: () => {},
			appendEntry: async () => {},
			appendEntries: async () => {},
			setSessionName: async (name: string) => {
				options.sessionNames?.push(name);
			},
			getSessionName: () => undefined,
			setLabel: async () => {},
			getActiveTools: () => ["intercom"],
			getAllTools: () => [],
			setActiveTools: () => {},
			refreshTools: () => {},
			getCommands: () => [],
			setModel: async () => false,
			getThinkingLevel: () => "off",
			setThinkingLevel: async () => {},
		},
		{
			getModel: () => undefined,
			getScopedModels: () => [],
			isIdle: () => true,
			isProjectTrusted: () => true,
			getSignal: () => undefined,
			abort: () => {},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => undefined,
			compact: () => {},
			getSystemPrompt: () => "",
		},
	);
	return runner;
}

function serializeToolSurface(tool: ToolDefinition | undefined): string {
	assert.ok(tool, "expected tool definition");
	return JSON.stringify({
		name: tool.name,
		label: tool.label,
		description: tool.description,
		promptSnippet: tool.promptSnippet,
		promptGuidelines: tool.promptGuidelines,
		parameters: tool.parameters,
		exposure: tool.exposure,
		detachmentRequiresReady: tool.detachmentRequiresReady,
		scriptAccess: tool.scriptAccess
			? {
					description: tool.scriptAccess.description,
					outputSchema: tool.scriptAccess.outputSchema,
				}
			: undefined,
	});
}

describe("lazy builtin intercom", () => {
	test("registers byte-identical tool, command, and shortcut surfaces compared to eager intercom without loading intercom module", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-intercom-"));
		tempDirs.push(dir);
		const [intercomEntry] = getMandatoryBuiltinExtensionPaths();
		assert.ok(intercomEntry, "expected mandatory intercom entry path");

		// Load lazy via loadExtensions (must register default lazy builtins and NOT load intercom module).
		const lazyLoaded = await loadExtensions([intercomEntry], dir);
		assert.equal(hasLazyBuiltinSpec("intercom"), true);
		assert.deepEqual(lazyLoaded.errors, []);
		assert.equal(lazyLoaded.extensions.length, 1);
		assert.equal(extensionLoaderTestHooks.hasNativeBuiltinFactory(intercomEntry), false);

		// Load eager directly from packages/intercom/index.ts and heavy directly from packages/intercom/index-heavy.ts.
		const eagerExt = await loadExtensionFromFactory(
			intercomEagerFactory,
			dir,
			createEventBus(),
			createExtensionRuntime(),
			intercomEntry,
		);
		const heavyExt = await loadExtensionFromFactory(
			intercomHeavyFactory,
			dir,
			createEventBus(),
			createExtensionRuntime(),
			intercomEntry,
		);
		const lazyExt = lazyLoaded.extensions[0]!;

		// Tool names & serialized JSON schemas/descriptions/snippets/guidelines/scriptAccess must be byte-identical
		// across lazy builtin, light wrapper, and heavy implementation.
		for (const ext of [lazyExt, eagerExt, heavyExt]) assert.deepEqual([...ext.tools.keys()], ["intercom"]);
		const heavySurface = serializeToolSurface(heavyExt.tools.get("intercom")?.definition);
		assert.equal(serializeToolSurface(lazyExt.tools.get("intercom")?.definition), heavySurface);
		assert.equal(serializeToolSurface(eagerExt.tools.get("intercom")?.definition), heavySurface);
		const intercomParams = lazyExt.tools.get("intercom")?.definition.parameters as {
			properties: {
				action: { enum: string[] };
				reason: { enum: string[] };
				interview: { properties: { questions: { items: { required: string[] } } } };
			};
		};
		assert.ok("delivery" in intercomParams.properties, "delivery parameter must exist");
		assert.ok(intercomParams.properties.action.enum.includes("supervisor"));
		assert.deepEqual(intercomParams.properties.reason.enum, [
			"need_decision",
			"progress_update",
			"interview_request",
		]);
		assert.deepEqual(intercomParams.properties.interview.properties.questions.items.required, [
			"id",
			"type",
			"question",
		]);
		assert.doesNotMatch(heavySurface, /contact_supervisor/);

		// scriptAccess.refuse parity across all actions
		const lazyRefuse = lazyExt.tools.get("intercom")!.definition.scriptAccess!.refuse!;
		const eagerRefuse = eagerExt.tools.get("intercom")!.definition.scriptAccess!.refuse!;
		for (const sample of [
			{ action: "list" },
			{ action: "status" },
			{ action: "pending" },
			{ action: "send", to: "peer-1" },
			{ action: "send", to: "subagents:*" },
			{ action: "send", to: "peer-*" },
			{ action: "send", to: "peer-1", replyTo: "msg-1" },
			{ action: "ask", to: "peer-1" },
			{ action: "supervisor", reason: "need_decision", message: "Choose" },
			{ action: "reply" },
			{ action: "join" },
		]) {
			assert.equal(lazyRefuse(sample), eagerRefuse(sample), `refuse mismatch for ${JSON.stringify(sample)}`);
		}

		// detachable parity
		const lazyDetach = lazyExt.tools.get("intercom")!.definition.detachable as (p: { action?: string }) => boolean;
		const eagerDetach = eagerExt.tools.get("intercom")!.definition.detachable as (p: { action?: string }) => boolean;
		for (const action of ["ask", "send", "list", "status", "reply", "cancel", "pending", "join", "leave"]) {
			assert.equal(lazyDetach({ action }), eagerDetach({ action }), `detachable mismatch for ${action}`);
		}

		// Commands & shortcuts parity (lazy === light === heavy)
		assert.deepEqual([...lazyExt.commands.keys()], [...eagerExt.commands.keys()]);
		assert.deepEqual([...lazyExt.commands.keys()], [...heavyExt.commands.keys()]);
		assert.equal(lazyExt.commands.get("intercom")?.description, heavyExt.commands.get("intercom")?.description);
		assert.equal(eagerExt.commands.get("intercom")?.description, heavyExt.commands.get("intercom")?.description);
		assert.deepEqual([...lazyExt.shortcuts.keys()], [...eagerExt.shortcuts.keys()]);
		assert.deepEqual([...lazyExt.shortcuts.keys()], [...heavyExt.shortcuts.keys()]);
		assert.equal(lazyExt.shortcuts.get("alt+m")?.description, heavyExt.shortcuts.get("alt+m")?.description);
		assert.equal(eagerExt.shortcuts.get("alt+m")?.description, heavyExt.shortcuts.get("alt+m")?.description);
		assert.equal(lazyExt.messageRenderers.has("intercom_message"), true);
		assert.equal(lazyExt.messageRenderers.has("intercom_subagent_wake"), true);
		assert.deepEqual([...lazyExt.messageRenderers.keys()], [...eagerExt.messageRenderers.keys()]);
	});

	test("the retired subagent bridge variables neither register contact_supervisor nor name the session", async () => {
		const names = [
			"ATOMIC_SUBAGENT_ORCHESTRATOR_TARGET",
			"PI_SUBAGENT_ORCHESTRATOR_TARGET",
			"ATOMIC_SUBAGENT_INTERCOM_SESSION_NAME",
			"PI_SUBAGENT_INTERCOM_SESSION_NAME",
			"ATOMIC_INTERCOM_JOIN_AT_STARTUP",
		] as const;
		const saved = names.map((name) => process.env[name]);
		for (const name of names) process.env[name] = name.endsWith("SESSION_NAME") ? "worker-from-env" : "supervisor";
		// Startup joins have their own test; this session must not schedule one.
		process.env.ATOMIC_INTERCOM_JOIN_AT_STARTUP = "0";
		try {
			const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-intercom-retired-env-"));
			tempDirs.push(dir);
			const [intercomEntry] = getMandatoryBuiltinExtensionPaths();
			assert.ok(intercomEntry);
			const lazyRuntime = createExtensionRuntime();
			const lazyExt = await loadExtensionFromFactory(
				createLazyBuiltinFactory(intercomLazyBuiltinSpec, async () => () => {}),
				dir,
				createEventBus(),
				lazyRuntime,
				"builtin:intercom",
			);
			const lightRuntime = createExtensionRuntime();
			const lightExt = await loadExtensionFromFactory(
				intercomEagerFactory,
				dir,
				createEventBus(),
				lightRuntime,
				intercomEntry,
			);
			for (const [ext, runtime] of [
				[lazyExt, lazyRuntime],
				[lightExt, lightRuntime],
			] as const) {
				const sessionNames: string[] = [];
				await startRunner(ext, runtime, dir, { sessionNames }).emit({ type: "session_start", reason: "startup" });
				assert.equal(ext.tools.has("contact_supervisor"), false);
				assert.deepEqual(sessionNames, []);
			}
		} finally {
			names.forEach((name, index) => {
				const value = saved[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			});
		}
	});

	test("lazy, light, and heavy intercom name a misplaced wait or an unknown action the same way (#6971)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-intercom-args-"));
		tempDirs.push(dir);
		const [intercomEntry] = getMandatoryBuiltinExtensionPaths();
		assert.ok(intercomEntry);
		const lazyLoaded = await loadExtensions([intercomEntry], dir);
		const load = (factory: typeof intercomEagerFactory) =>
			loadExtensionFromFactory(factory, dir, createEventBus(), createExtensionRuntime(), intercomEntry);
		const prepares = [
			lazyLoaded.extensions[0]!,
			await load(intercomEagerFactory),
			await load(intercomHeavyFactory),
		].map((extension) => {
			const prepare = extension.tools.get("intercom")?.definition.prepareArguments;
			assert.ok(prepare);
			return (args: Record<string, unknown>) => {
				try {
					return { ok: prepare(args) };
				} catch (error) {
					return { error: (error as Error).message };
				}
			};
		});
		const valid = "Valid actions: list, groups, join, leave, send, ask, reply, pending, cancel, status, supervisor.";
		const askWait = 'wait: { kind: "foreground", budgetMs: 60000 }';
		const cases: ReadonlyArray<readonly [Record<string, unknown>, { ok: unknown } | { error: string }]> = [
			[
				{ action: "ask", to: "peer", message: "hi", budgetMs: 60000 },
				{
					error: `Invalid intercom ask: remove top-level budgetMs. An ask takes no top-level budgetMs or timeout; set how long it waits for a reply with ${askWait}.`,
				},
			],
			[
				{ action: "ask", to: "peer", message: "hi", timeout: 30, budgetMs: 5 },
				{
					error: `Invalid intercom ask: remove top-level budgetMs and timeout. An ask takes no top-level budgetMs or timeout; set how long it waits for a reply with ${askWait}.`,
				},
			],
			[
				{ action: "send", to: "peer", message: "hi", timeout: 30 },
				{ ok: { action: "send", to: "peer", message: "hi", timeout: 30 } },
			],
			[
				{ action: "wait", id: "ask-1" },
				{
					error: `Unknown action: wait. ${valid} Intercom has no action "wait": to wait for a reply, call ask directly, not from a codemode script, with ${askWait}; a reply that misses the wait arrives later as a message.`,
				},
			],
			[{ action: "broadcast" }, { error: `Unknown action: broadcast. ${valid}` }],
			[
				{ action: "ask", to: "peer", message: "hi", budgetMs: null, timeout: null },
				{ ok: { action: "ask", to: "peer", message: "hi", budgetMs: null, timeout: null } },
			],
			[
				{ action: "ask", to: "peer", message: "hi", wait: { budgetMs: "50" } },
				{ ok: { action: "ask", to: "peer", message: "hi", wait: { kind: "foreground", budgetMs: 50 } } },
			],
		];
		for (const [args, expected] of cases) {
			for (const prepare of prepares) assert.deepEqual(prepare(args), expected, JSON.stringify(args));
		}
		for (const prepare of prepares) {
			const result = prepare({ action: "send", to: "peer", message: "hi", wait: { kind: "later" } });
			assert.ok("error" in result && result.error.startsWith("Invalid intercom wait: "), JSON.stringify(result));
		}
	});

	test("a typed child keeps the root intercom schema and adds no standalone supervisor tool", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-intercom-typed-"));
		tempDirs.push(dir);
		const [intercomEntry] = getMandatoryBuiltinExtensionPaths();
		assert.ok(intercomEntry);

		const heavyExt = await loadExtensionFromFactory(
			intercomHeavyFactory,
			dir,
			createEventBus(),
			createExtensionRuntime(),
			intercomEntry,
		);
		const rootSurface = serializeToolSurface(heavyExt.tools.get("intercom")?.definition);

		const lazyFactory = createLazyBuiltinFactory(intercomLazyBuiltinSpec, async () => () => {});
		const lazyRuntime = createExtensionRuntime();
		const lazyExt = await loadExtensionFromFactory(
			lazyFactory,
			dir,
			createEventBus(),
			lazyRuntime,
			"builtin:intercom",
		);
		const subagentPolicy = {
			depth: 1,
			intercom: {
				sessionName: "worker-1",
				orchestratorTarget: "supervisor-1",
				group: "g1",
			},
			startup: {
				signal: AbortSignal.abort(),
				firstTurnPending: () => false,
				enterStep: () => {},
			},
		};
		await startRunner(lazyExt, lazyRuntime, dir, { subagentPolicy }).emit({
			type: "session_start",
			reason: "startup",
		});
		assert.deepEqual([...lazyExt.tools.keys()], ["intercom"]);
		assert.equal(serializeToolSurface(lazyExt.tools.get("intercom")?.definition), rootSurface);

		const lightRuntime = createExtensionRuntime();
		const lightExt = await loadExtensionFromFactory(
			intercomEagerFactory,
			dir,
			createEventBus(),
			lightRuntime,
			intercomEntry,
		);
		await startRunner(lightExt, lightRuntime, dir, { subagentPolicy }).emit({
			type: "session_start",
			reason: "startup",
		});
		assert.deepEqual([...lightExt.tools.keys()], ["intercom"]);
		assert.equal(serializeToolSurface(lightExt.tools.get("intercom")?.definition), rootSurface);
	});

	test("answers dormant drop/ack/mark-ended/release bus requests and format-released-reply without activating", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-intercom-bus-"));
		tempDirs.push(dir);
		const [intercomEntry] = getMandatoryBuiltinExtensionPaths();
		assert.ok(intercomEntry);
		const bus = createEventBus();
		const loaded = await loadExtensions([intercomEntry], dir, bus);
		assert.deepEqual(loaded.errors, []);
		const runner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			dir,
			SessionManager.inMemory(dir),
			new ModelRegistry(AuthStorage.inMemory()),
		);
		runner.bindCore(
			{
				sendMessage: () => {},
				sendMessages: () => {},
				sendUserMessage: () => {},
				appendEntry: async () => {},
				appendEntries: async () => {},
				setSessionName: async () => {},
				getSessionName: () => undefined,
				setLabel: async () => {},
				getActiveTools: () => ["intercom"],
				getAllTools: () => [],
				setActiveTools: () => {},
				refreshTools: () => {},
				getCommands: () => [],
				setModel: async () => false,
				getThinkingLevel: () => "off",
				setThinkingLevel: async () => {},
			},
			{
				getModel: () => undefined,
				getScopedModels: () => [],
				isIdle: () => true,
				isProjectTrusted: () => true,
				getSignal: () => undefined,
				abort: () => {},
				hasPendingMessages: () => false,
				shutdown: () => {},
				getContextUsage: () => undefined,
				compact: () => {},
				getSystemPrompt: () => "",
			},
		);

		for (const [channel, payload] of [
			["subagent:drop-released-children", { childNames: ["worker-1"] }],
			["subagent:acknowledge-released-child-wake", { childName: "worker-1" }],
			["subagent:mark-ended-children", { children: [{ childName: "worker-1", outcome: "completed" }] }],
			["subagent:release-restoring-child", { capability: "cap-1" }],
		] as const) {
			const req: Record<string, unknown> = { ...payload };
			bus.emit(channel, req);
			assert.ok(req.completion instanceof Promise, `${channel} must assign completion synchronously`);
			await req.completion;
		}

		for (const [toolName, args, sender] of [
			["intercom", { action: "ask", to: "peer-1" }, "peer-1"],
			["intercom", { action: "supervisor", reason: "need_decision" }, "supervisor"],
			["contact_supervisor", { reason: "need_decision" }, "supervisor"],
		] as const) {
			const request: ReleasedReplyFormatRequest = {
				toolName,
				args,
				outcome: { kind: "reply", reply: { replyTo: "ask-1", text: "looks good" } },
			};
			bus.emit("intercom:format-released-reply", request);
			assert.ok(request.result?.ok);
			assert.equal(request.result.formatted.content[0]?.text, `**Reply from ${sender}:**\nlooks good`);
		}
	});

	test("untrusted folder startup join survives agent_end and joins after a single 3s delay without a second 3s wait", async () => {
		const savedJoin = process.env.ATOMIC_INTERCOM_JOIN_AT_STARTUP;
		delete process.env.ATOMIC_INTERCOM_JOIN_AT_STARTUP;
		vi.useFakeTimers();
		try {
			const dir = mkdtempSync(join(tmpdir(), "atomic-lazy-intercom-join-"));
			tempDirs.push(dir);
			let implJoinCalls = 0;
			let implLoadCount = 0;
			const factory = createLazyBuiltinFactory(intercomLazyBuiltinSpec, async () => {
				implLoadCount += 1;
				return (atomic) => {
					atomic.events.on("intercom:startup-join", (payload) => {
						implJoinCalls += 1;
						(payload as { completion?: Promise<void> }).completion = Promise.resolve();
					});
				};
			});
			const bus = createEventBus();
			const runtime = createExtensionRuntime();
			const ext = await loadExtensionFromFactory(factory, dir, bus, runtime, "builtin:intercom");
			const runner = new ExtensionRunner(
				[ext],
				runtime,
				dir,
				SessionManager.inMemory(dir),
				new ModelRegistry(AuthStorage.inMemory()),
			);
			runner.bindCore(
				{
					sendMessage: () => {},
					sendMessages: () => {},
					sendUserMessage: () => {},
					appendEntry: async () => {},
					appendEntries: async () => {},
					setSessionName: async () => {},
					getSessionName: () => undefined,
					setLabel: async () => {},
					getActiveTools: () => ["intercom"],
					getAllTools: () => [],
					setActiveTools: () => {},
					refreshTools: () => {},
					getCommands: () => [],
					setModel: async () => false,
					getThinkingLevel: () => "off",
					setThinkingLevel: async () => {},
				},
				{
					getModel: () => undefined,
					getScopedModels: () => [],
					isIdle: () => true,
					// Untrusted folder!
					isProjectTrusted: () => false,
					getSignal: () => undefined,
					abort: () => {},
					hasPendingMessages: () => false,
					shutdown: () => {},
					getContextUsage: () => undefined,
					compact: () => {},
					getSystemPrompt: () => "",
				},
			);
			runner.setUIContext(runner.getUIContext(), "tui", false);
			await runner.emit({ type: "session_start", reason: "startup" });
			assert.equal(implLoadCount, 0);

			// First prompt runs and completes before the 3s timer fires (agent_end clears active agentStart).
			await runner.emit({ type: "agent_start" });
			await runner.emit({ type: "agent_end", messages: [] });
			assert.equal(implLoadCount, 0);

			// At 3s, dormantJoin fires, activates Intercom once, and dispatches intercom:startup-join immediately.
			await vi.advanceTimersByTimeAsync(3_100);
			assert.equal(implLoadCount, 1);
			assert.equal(implJoinCalls, 1);
		} finally {
			vi.useRealTimers();
			if (savedJoin === undefined) delete process.env.ATOMIC_INTERCOM_JOIN_AT_STARTUP;
			else process.env.ATOMIC_INTERCOM_JOIN_AT_STARTUP = savedJoin;
		}
	});
});
