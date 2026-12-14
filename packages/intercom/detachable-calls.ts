import { type ExtensionAPI, isStaleExtensionContextError } from "@bastani/atomic";

export function intercomCallMayDetach(params: { readonly action?: string; readonly reason?: string }): boolean {
	return (
		params.action === "ask" ||
		(params.action === "supervisor" && (params.reason === "need_decision" || params.reason === "interview_request"))
	);
}

export function heavyToolCallMayDetach(toolName: string, params: { readonly action?: string; readonly reason?: string }): boolean {
	return toolName === "intercom" && intercomCallMayDetach(params);
}

export async function appendEntryUnlessReleased<T>(
	atomic: Pick<ExtensionAPI, "appendEntry">,
	customType: string,
	data: T,
): Promise<"appended" | "released"> {
	try {
		await atomic.appendEntry(customType, data);
		return "appended";
	} catch (error) {
		if (isStaleExtensionContextError(error)) return "released";
		throw error;
	}
}
