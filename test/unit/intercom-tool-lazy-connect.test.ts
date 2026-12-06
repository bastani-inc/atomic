import assert from "node:assert/strict";
import type { ExtensionAPI, ToolDefinition } from "@bastani/atomic";
import { type Static, Type } from "typebox";
import { describe, test } from "vitest";
import intercom from "../../packages/intercom/index.js";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => void | Promise<void>;

const EmptyParams = Type.Object({});
type EmptyParams = Static<typeof EmptyParams>;

function fixture(options: { authorizationReject?: boolean; heavyMayDetach?: () => boolean } = {}) {
	const handlers = new Map<string, Handler[]>();
	const eventHandlers = new Map<string, Array<(payload: unknown) => void>>();
	const tools = new Map<string, ToolDefinition>();
	const sequence: string[] = [];
	const sessionNames: string[] = [];
	let imports = 0;
	const pi = {
		on(name: string, handler: Handler) {
			const current = handlers.get(name) ?? [];
			current.push(handler);
			handlers.set(name, current);
		},
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		registerShortcut() {},
		setSessionName(name: string) {
			sessionNames.push(name);
		},
		getActiveTools: () => ["intercom"],
		setActiveTools() {},
		events: {
			on(name: string, handler: (payload: unknown) => void) {
				const current = eventHandlers.get(name) ?? [];
				current.push(handler);
				eventHandlers.set(name, current);
			},
		},
	};
	intercom(pi as never, {
		async importHeavy() {
			imports += 1;
			sequence.push("heavy-loaded");
			return {
				default(heavyPi: ExtensionAPI) {
					heavyPi.on("session_start", () => {
						sequence.push("session-start-replayed");
					});
					heavyPi.events.on("subagent:supervisor-authorization", (payload) => {
						const request = payload as { childName: string; completion?: Promise<object> };
						request.completion = options.authorizationReject
							? Promise.reject(new Error("authorization rejected"))
							: Promise.resolve({
									capability: "capability-1",
									supervisorSessionId: "supervisor-id",
									childName: request.childName,
								});
					});
					for (const name of ["intercom", "contact_supervisor"] as const) {
						heavyPi.registerTool({
							name,
							label: name,
							description: name,
							parameters: EmptyParams,
							detachable: () => options.heavyMayDetach?.() === true,
							async execute() {
								sequence.push(`${name}-connected`);
								return { content: [{ type: "text", text: "connected" }], details: {} };
							},
						});
					}
				},
			};
		},
	});
	const ctx = { hasUI: true };
	async function emit(name: string, event: Record<string, unknown>, context = ctx): Promise<void> {
		for (const handler of handlers.get(name) ?? []) await handler(event, context);
	}
	async function executeTool(name: string): Promise<void> {
		const tool = tools.get(name);
		assert.ok(tool, `${name} tool should be registered`);
		await tool.execute("tool-call", {} as EmptyParams, new AbortController().signal, undefined, ctx as never);
	}
	function emitEvent(name: string, payload: unknown): void {
		for (const handler of eventHandlers.get(name) ?? []) handler(payload);
	}
	return {
		sequence,
		sessionNames,
		tools,
		get imports() {
			return imports;
		},
		emit,
		emitEvent,
		executeTool,
	};
}

/** A subagent's typed Intercom identity, with a start already given up so it doesn't connect at startup. */
const childContext = {
	hasUI: false,
	subagentPolicy: {
		depth: 1,
		intercom: { sessionName: "worker-1", orchestratorTarget: "supervisor-1", group: "g1" },
		startup: { signal: AbortSignal.abort(), firstTurnPending: () => false, enterStep: () => {} },
	},
};

describe("lightweight intercom tool-driven connection", () => {
	test("lightweight tools defer reply-wait detachment to the connected broker's policy (#4326)", async () => {
		let local = false;
		const current = fixture({ heavyMayDetach: () => local });
		const mayDetach = (name: string, params: Record<string, string>): boolean => {
			const predicate = current.tools.get(name)?.detachable;
			return typeof predicate === "function" ? predicate(params as never) : predicate === true;
		};
		await current.emit("session_start", { type: "session_start", reason: "startup" }, childContext);
		assert.equal(mayDetach("intercom", { action: "ask" }), true, "a call may start before its connection exists");
		assert.equal(mayDetach("intercom", { action: "send" }), false);
		assert.equal(mayDetach("contact_supervisor", { reason: "need_decision", message: "?" }), true);
		assert.equal(mayDetach("contact_supervisor", { reason: "interview_request" }), true);
		assert.equal(mayDetach("contact_supervisor", { reason: "progress_update", message: "done" }), false);
		await current.executeTool("intercom");
		assert.equal(mayDetach("intercom", { action: "ask" }), false, "multi-node routing keeps the call live");
		assert.equal(mayDetach("contact_supervisor", { reason: "need_decision" }), false);
		local = true;
		assert.equal(mayDetach("intercom", { action: "ask" }), true);
		assert.equal(mayDetach("contact_supervisor", { reason: "need_decision" }), true);
		assert.equal(mayDetach("intercom", { action: "send" }), false);
	});

	test("foreground subagent launch does not load or connect Intercom", async () => {
		const current = fixture();
		await current.emit("session_start", { type: "session_start", reason: "startup" });
		await current.emit("tool_execution_start", {
			type: "tool_execution_start",
			toolCallId: "child-1",
			toolName: "subagent",
			args: { agent: "worker", task: "work independently" },
		});
		assert.equal(current.imports, 0);
		assert.deepEqual(current.sequence, []);
	});

	test("intercom tool invocation lazily loads the runtime", async () => {
		const current = fixture();
		await current.emit("session_start", { type: "session_start", reason: "startup" });
		assert.equal(current.imports, 0);
		await current.executeTool("intercom");
		assert.equal(current.imports, 1);
		assert.deepEqual(current.sequence, ["heavy-loaded", "session-start-replayed", "intercom-connected"]);
	});

	test("the retired subagent bridge variables neither name the session nor register contact_supervisor", async () => {
		const names = [
			"ATOMIC_SUBAGENT_ORCHESTRATOR_TARGET",
			"PI_SUBAGENT_ORCHESTRATOR_TARGET",
			"ATOMIC_SUBAGENT_INTERCOM_SESSION_NAME",
			"PI_SUBAGENT_INTERCOM_SESSION_NAME",
		] as const;
		const previous = names.map((name) => process.env[name]);
		for (const name of names) process.env[name] = name.endsWith("SESSION_NAME") ? "worker-from-env" : "parent";
		try {
			const current = fixture();
			await current.emit("session_start", { type: "session_start", reason: "startup" }, { hasUI: false });
			assert.deepEqual(current.sessionNames, []);
			assert.equal(current.tools.has("contact_supervisor"), false);
			assert.equal(current.imports, 0);
		} finally {
			names.forEach((name, index) => {
				const value = previous[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			});
		}
	});

	test("supervisor authorization synchronously owns the request and lazy-loads its provider", async () => {
		const current = fixture();
		await current.emit("session_start", { type: "session_start", reason: "startup" });
		const request: { childName: string; completion?: Promise<unknown> } = { childName: "child-1" };
		current.emitEvent("subagent:supervisor-authorization", request);
		assert.ok(request.completion, "the lightweight listener must claim synchronously");
		assert.deepEqual(await request.completion, {
			capability: "capability-1",
			supervisorSessionId: "supervisor-id",
			childName: "child-1",
		});
		assert.equal(current.imports, 1);
	});

	test("supervisor authorization propagates provider rejection", async () => {
		const current = fixture({ authorizationReject: true });
		await current.emit("session_start", { type: "session_start", reason: "startup" });
		const request: { childName: string; completion?: Promise<unknown> } = { childName: "child-1" };
		current.emitEvent("subagent:supervisor-authorization", request);
		assert.ok(request.completion);
		await assert.rejects(request.completion, /authorization rejected/);
	});
});
