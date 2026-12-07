import { currentWorktreeRootMappings, mapRestoredPathAsync } from "../resume/path-mapping.ts";
import type { ExtensionAPI } from "./types.ts";

const restoredPath = Symbol.for("atomic.subagents/restored-path@1");

/**
 * Only the verified shipped subagents extension receives this symbol: `path` as it resolves under the restores of the
 * sessions and runs the current work belongs to, which a woken child's recorded working directory goes through.
 */
export function installBuiltinRestoredPath(api: ExtensionAPI): void {
	Object.defineProperty(api, restoredPath, {
		value: (path: string): Promise<string> => mapRestoredPathAsync(path, currentWorktreeRootMappings()),
	});
}
