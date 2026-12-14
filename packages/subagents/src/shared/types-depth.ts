import type { ExtensionContext } from "@bastani/atomic";

// Depth is admission state carried in the typed child policy, not process environment.

/** Read the admitted depth carried by an in-process child session. */
export function getCurrentSubagentDepth(ctx: Pick<ExtensionContext, "subagentPolicy">): number {
	const depth = ctx.subagentPolicy?.depth;
	return typeof depth === "number" && Number.isInteger(depth) && depth >= 0 ? depth : 0;
}

export function isSubagentChildSession(ctx: Pick<ExtensionContext, "subagentPolicy">): boolean {
	return getCurrentSubagentDepth(ctx) >= 1;
}

export const DEFAULT_SUBAGENT_MAX_DEPTH = 3;

export const SUBAGENT_CHILD_DELEGATION_BLOCKED_MESSAGE =
	"The subagent depth limit has been reached. Complete your assigned task directly.";
