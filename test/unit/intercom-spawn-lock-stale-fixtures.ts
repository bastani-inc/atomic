import { readdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { makeTempDirectory } from "../helpers/runtime.js";

export const tempDir = makeTempDirectory("ic5132-");

/** Files other than the lock itself that a removal left beside it. */
export function leftovers(path: string): string[] {
	const name = basename(path);
	return readdirSync(dirname(path)).filter((entry) => entry.startsWith(`${name}.`));
}
