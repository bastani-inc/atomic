import { randomUUID } from "node:crypto";
import { runToolCall } from "@bastani/atomic-agent-core";
import { type ToolCall, Type } from "@bastani/atomic-ai";
import { Value } from "@bastani/atomic-ai/utils/typebox/value";
import type { AgentSession } from "./agent-session.js";
import type { AgentSessionInternalSurface } from "./agent-session-methods.ts";
import { getCallableTools } from "./agent-session-nested-tools.js";
import type { SubagentRequest, SubagentResponse } from "./subagent-client.js";
import { holdMovableScript, runNestedCall } from "./tasks/foreground-calls.js";

const exact = { additionalProperties: false };
const id = Type.String({ pattern: "\\S" });
const childId = Type.String({ pattern: "^[^:]+:\\d+$" });
const requests = Type.Union([
	Type.Object({ action: Type.Literal("list") }, exact),
	Type.Object({ action: Type.Literal("status"), id: Type.Optional(id) }, exact),
	Type.Object({ action: Type.Literal("wait"), id, budgetMs: Type.Optional(Type.Integer({ minimum: 0 })) }, exact),
	Type.Object({ action: Type.Literal("resume"), id: childId, message: Type.Optional(Type.String()) }, exact),
	Type.Object({ action: Type.Union([Type.Literal("pause"), Type.Literal("quit")]), id }, exact),
	Type.Object(
		{
			action: Type.Literal("launch"),
			agent: id,
			task: Type.Optional(Type.String()),
			context: Type.Optional(Type.Union([Type.Literal("fork"), Type.Literal("fresh")])),
			model: Type.Optional(id),
			heartbeatMs: Type.Optional(Type.Integer({ minimum: 0 })),
			group: Type.Optional(Type.Union([id, Type.Literal(true)])),
		},
		exact,
	),
]);

export async function executeSubagentRequest(
	session: AgentSession,
	request: SubagentRequest,
): Promise<SubagentResponse> {
	if (!Value.Check(requests, request)) throw new Error("Invalid subagent request: check the action, ID and options");
	const internal = session as unknown as AgentSessionInternalSurface;
	if (internal._disposed) throw new Error("Session closed");
	const tool = getCallableTools(internal).find(({ name }) => name === "subagent");
	const schema = session.getToolDefinition("subagent")?.scriptAccess?.outputSchema;
	if (!tool || !schema) throw new Error("The subagent tool is not enabled for this session");
	const { action, ...options } = request;
	const call: ToolCall = {
		type: "toolCall",
		name: "subagent",
		id: randomUUID(),
		arguments: action === "launch" ? options : { ...request },
	};
	const runner = session.extensionRunner;
	const signal = AbortSignal.any([runner.createContext().sessionSignal]);
	const { agent } = session;
	const { model, messages, tools } = agent.state;
	const invoke = () =>
		runToolCall(call, {
			tools: [tool],
			context: { messages, tools },
			assistantMessage: {
				role: "assistant",
				content: [call],
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "toolUse",
				timestamp: Date.now(),
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
			beforeToolCall: agent.beforeToolCall,
			afterToolCall: agent.afterToolCall,
			signal,
		});
	const { result, isError } = await runner.runNestedTool(call.id, `host:${call.id}`, async () => {
		const release = holdMovableScript(signal);
		try {
			return await runNestedCall(signal, invoke);
		} finally {
			release();
		}
	});
	const data = result.structuredContent;
	const response =
		data && typeof data === "object" && "action" in data && data.action === action && Value.Check(schema, data)
			? (data as SubagentResponse)
			: undefined;
	const refused =
		response?.action === "launch" && response.tasks.length === 1 && response.tasks[0]?.state === "refused";
	if (isError && !refused)
		throw new Error(
			result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") ||
				`Subagent ${action} failed`,
		);
	if (
		!response ||
		(response.action === "wait" && (response.outcome === "settled") !== (response.result !== undefined))
	)
		throw new Error(`Invalid subagent ${action} response`);
	return response;
}
