import { getBuiltinExtensionEntryLabel } from "./extensions/builtin-extension-entry-labels.ts";
import type { ToolDefinition } from "./extensions/tool-types.ts";
import type { RegisteredTool, SubagentChildPolicy } from "./extensions/types.ts";

export interface NativeMcpToolIdentity {
	readonly server: string;
	readonly tool: string;
}

export const initialMcpRegistrations = new WeakMap<
	AbortSignal,
	(policy: Pick<SubagentChildPolicy, "tools" | "mcpDirectTools">, signal?: AbortSignal) => Promise<void>
>();

const nativeToolIdentities = new WeakMap<ToolDefinition, NativeMcpToolIdentity>();

export function markNativeMcpToolDefinition(definition: ToolDefinition, identity: NativeMcpToolIdentity): void {
	nativeToolIdentities.set(definition, identity);
}

export function getNativeMcpToolIdentity(definition: ToolDefinition): NativeMcpToolIdentity | undefined {
	return nativeToolIdentities.get(definition);
}

export function matchesMcpDirectToolSelection(selections: readonly string[], server: string, tool: string): boolean {
	return selections.some((selection) => {
		let end = selection.length;
		while (end > 0 && selection[end - 1] === "/") end--;
		const value = selection.slice(0, end);
		return value === server || value === `${server}/${tool}`;
	});
}

export function selectedMcpToolGrant(policy: SubagentChildPolicy, server: string, tool: string, name: string) {
	if (policy.mcpToolGrants) {
		return policy.mcpToolGrants.find((entry) => entry.server === server && entry.tool === tool);
	}
	if (policy.tools?.includes(name) || matchesMcpDirectToolSelection(policy.mcpDirectTools ?? [], server, tool)) {
		return { server, tool, deferred: false, active: true };
	}
	return undefined;
}

export function isSelectedNativeMcpTool(
	registration: RegisteredTool,
	policy: SubagentChildPolicy | undefined,
): boolean {
	if (!policy || (policy.depth ?? 0) < 1) return false;
	if (registration.definition.exposure === "hidden") return false;
	const { sourceInfo } = registration;
	if (sourceInfo.configurationOrigin !== "bundled") return false;
	if (sourceInfo.path !== "builtin:mcp" && getBuiltinExtensionEntryLabel(sourceInfo.path) !== "mcp") return false;
	const identity = getNativeMcpToolIdentity(registration.definition);
	return (
		identity !== undefined &&
		selectedMcpToolGrant(policy, identity.server, identity.tool, registration.definition.name) !== undefined
	);
}
