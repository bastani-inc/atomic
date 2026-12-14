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
): ChildModePolicy {
	const tools = spec.tools ?? spec.agent.tools;
	return {
		managementActions: "restricted",
		maxDepth,
		fanoutAuthorized:
			depth < maxDepth &&
			(tools === undefined || selectsSubagent(tools)) &&
			!(spec.excludedTools && selectsSubagent(spec.excludedTools)),
		inheritProjectContext: spec.agent.inheritProjectContext,
		inheritSkills: spec.agent.inheritSkills,
	};
}
