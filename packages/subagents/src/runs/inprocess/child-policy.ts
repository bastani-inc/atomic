import * as atomicHost from "@bastani/atomic";

export type ChildModePolicy = atomicHost.SubagentChildPolicy;

function selectsSubagent(tools: readonly string[]): boolean {
	// An older host can reload this extension before it has the SDK's pattern matcher.
	return atomicHost.createToolNameMatcher?.(tools)("subagent") ?? tools.includes("subagent");
}

export function resolveChildModePolicy(
	spec: {
		readonly tools?: readonly string[];
		readonly excludedTools?: readonly string[];
		readonly agent: {
			readonly tools?: readonly string[];
			readonly inheritProjectContext: boolean;
			readonly inheritSkills: boolean;
		};
	},
	depth: number,
	maxDepth: number,
	selection?: Pick<atomicHost.CreateAgentSessionOptions, "tools" | "excludedTools" | "builtins" | "noTools">,
): ChildModePolicy {
	const tools = selection?.tools ?? spec.tools ?? spec.agent.tools;
	const excluded = selection?.excludedTools ?? spec.excludedTools;
	return {
		managementActions: "restricted",
		maxDepth,
		fanoutAuthorized:
			depth < maxDepth &&
			selection?.builtins?.subagents !== false &&
			selection?.noTools !== "all" &&
			(tools === undefined || selectsSubagent(tools)) &&
			!(excluded && selectsSubagent(excluded)),
		inheritProjectContext: spec.agent.inheritProjectContext,
		inheritSkills: spec.agent.inheritSkills,
	};
}
