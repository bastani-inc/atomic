import type { SpawnedProcess } from "../../../test/helpers/runtime.js";

export const children: SpawnedProcess[] = [];

export function captureWarnings(): { warnings: Error[]; stop: () => void } {
	const warnings: Error[] = [];
	const listener = (warning: Error) => warnings.push(warning);
	process.on("warning", listener);
	return { warnings, stop: () => process.off("warning", listener) };
}

export async function waitForWarnings(): Promise<void> {
	// process.emitWarning delivers on the next tick.
	await new Promise((resolve) => setImmediate(resolve));
}
