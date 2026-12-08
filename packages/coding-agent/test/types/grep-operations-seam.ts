import type { GrepOperations } from "../../src/core/tools/grep.js";

export const directoryOnly: GrepOperations = { isDirectory: () => true };
export const asynchronousDirectory: GrepOperations = { isDirectory: async () => true };
// @ts-expect-error `readFile` was removed in 0.12.0: context lines come from the local search
export const withReader: GrepOperations = { isDirectory: () => true, readFile: (_path: string) => "context" };
