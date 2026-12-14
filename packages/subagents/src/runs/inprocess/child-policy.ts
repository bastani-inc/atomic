import type { SubagentChildPolicy } from "@bastani/atomic";

export type ChildModePolicy = SubagentChildPolicy;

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
			(tools === undefined || tools.includes("subagent")) &&
			!spec.excludedTools?.includes("subagent"),
		inheritProjectContext: spec.agent.inheritProjectContext,
		inheritSkills: spec.agent.inheritSkills,
	};
}
