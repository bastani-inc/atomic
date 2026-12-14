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

type DepthContext = Pick<ExtensionContext, "subagentPolicy" | "sessionManager">;

export function getCurrentSubagentMaxDepth(ctx: DepthContext): number {
	return ctx.subagentPolicy?.maxDepth ?? ctx.sessionManager.getSubagentMaxDepth?.() ?? DEFAULT_SUBAGENT_MAX_DEPTH;
}

export function resolveResumedSubagentDepth(
	ctx: DepthContext,
	child: { readonly depth?: number; readonly maxDepth?: number },
): { depth: number; maxDepth: number } | undefined {
	for (const value of [child.depth, child.maxDepth]) {
		if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 255)) return undefined;
	}
	const depth = Math.max(child.depth ?? 1, getCurrentSubagentDepth(ctx) + 1);
	const maxDepth = Math.min(child.maxDepth ?? 1, getCurrentSubagentMaxDepth(ctx));
	return depth <= maxDepth ? { depth, maxDepth } : undefined;
}

export const SUBAGENT_CHILD_DELEGATION_BLOCKED_MESSAGE =
	"The subagent depth limit has been reached. Complete your assigned task directly.";
