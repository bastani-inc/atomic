import { startupNodeOptions } from "@bastani/atomic-codemode/node-options";
import { readTextFileSync } from "./read-text-file.ts";

interface StartupStages {
	readonly version: 1;
	readonly stages: number;
}

/**
 * Options under which code of the user's can resolve or load a module differently for each importer: a stage, a new
 * importer, could then load something else than the session's own modules would.
 */
const RESOLUTION_OPTIONS = new Set([
	"--require",
	"-r",
	"--import",
	"--loader",
	"--experimental-loader",
	"--preserve-symlinks",
	"--preserve-symlinks-main",
	"--experimental-policy",
	// Conditions choose which file of a package a name resolves to.
	"--conditions",
	"-C",
	"--no-addons",
	// A configuration file can hold any of these, which then show nowhere in the process's own options.
	"--experimental-config-file",
	"--experimental-default-config-file",
	"--config-file",
]);

/** Where this build's stages are: beside its own modules, found as this module's own imports are. */
const STAGES_DIR = new URL("../startup-stages/", import.meta.url);

function readStageCount(): number {
	try {
		const stages = JSON.parse(readTextFileSync(new URL("stages.json", STAGES_DIR))) as StartupStages;
		return stages.version === 1 && Number.isInteger(stages.stages) ? stages.stages : 0;
	} catch {
		return 0;
	}
}

/**
 * Loads the stages one at a time, with a turn of the event loop after each. A stage that fails, or has not run in full
 * by the turn after it, ends the stages: the session's own imports then take the rest as before, and report a failure
 * where they always did. Without stages (a source checkout, a build without them), or with a preload, a module loader
 * or another option that changes how modules resolve, nothing loads here.
 */
export async function loadStartupStages(): Promise<void> {
	// Bun loads a module graph across turns of the event loop already, in an order that varies from run to run.
	if (process.versions.bun !== undefined) return;
	if (startupNodeOptions().some((option) => RESOLUTION_OPTIONS.has(option.name))) return;
	const count = readStageCount();
	for (let stage = 0; stage < count; stage++) {
		// Each stage has run in full before the next one starts: the order of the modules depends on it.
		const run: { outcome: "running" | "loaded" | "failed" } = { outcome: "running" };
		import(new URL(`${stage}.js`, STAGES_DIR).href).then(
			() => {
				run.outcome = "loaded";
			},
			() => {
				run.outcome = "failed";
			},
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (run.outcome !== "loaded") return;
	}
}
