import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { installLifecycleTraceFromEnv, markLifecycleTiming } from "../core/lifecycle-timings.ts";
import { ATOMIC_AI_AGENT } from "../utils/agent-attribution.ts";
import { setInvokedSplitLauncherPath } from "../utils/invoked-split-launcher.js";
import { readTextFileSync } from "../utils/read-text-file.ts";
import { stripBom } from "../utils/text.ts";
import { useBundledSqlite } from "./bundled-sqlite.js";
import {
	INTERNAL_INTERCOM_BROKER_ARG,
	INTERNAL_INTERCOM_BROKER_RELAY_ARG,
	INTERNAL_INTERCOM_BROKER_RELAY_CAPABILITY,
	importInternalIntercomBroker,
	installBrokerHostModules,
	runInternalIntercomBrokerRelay,
} from "./internal-intercom-broker.js";

installLifecycleTraceFromEnv();
markLifecycleTiming("process-entry");

const APP_NAME = "atomic";

process.title = APP_NAME;
process.env.ATOMIC_CODING_AGENT = "true";
process.env.AI_AGENT = ATOMIC_AI_AGENT;
process.emitWarning = (() => {}) as typeof process.emitWarning;

// Sidecars and any child launch must keep using this payload if its installer switches the active launcher.
const invokedLauncher = process.execPath;
setInvokedSplitLauncherPath(invokedLauncher);
let physicalLauncher = invokedLauncher;
try {
	physicalLauncher = realpathSync(invokedLauncher);
} catch {
	// The executable can disappear while starting. Keep the runtime's path for loading sidecars in that case.
}
if (physicalLauncher !== invokedLauncher) process.execPath = physicalLauncher;

// Before anything opens a database, the broker included.
useBundledSqlite(dirname(process.execPath), (message) => console.error(message));

const args = process.argv.slice(2);
const appPath = join(dirname(process.execPath), "app.js");

function readVersion(): string {
	try {
		const packageJsonPath = join(dirname(process.execPath), "package.json");
		const pkg = JSON.parse(stripBom(readTextFileSync(packageJsonPath))) as { version?: unknown };
		return typeof pkg.version === "string" ? pkg.version : "0.0.0";
	} catch {
		return "0.0.0";
	}
}

if (args[0] === INTERNAL_INTERCOM_BROKER_RELAY_ARG) {
	runInternalIntercomBrokerRelay();
} else if (args[0] === INTERNAL_INTERCOM_BROKER_ARG) {
	if (args.length !== 2) {
		console.error(`Atomic startup error: ${INTERNAL_INTERCOM_BROKER_ARG} requires exactly one broker module path`);
		process.exit(1);
	}
	installBrokerHostModules(appPath);
	void importInternalIntercomBroker(args[1]).catch((error: Error) => {
		console.error(`Atomic startup error: ${error.message}`);
		process.exit(1);
	});
} else {
	if (args[0] === "--version" || args[0] === "-v") {
		console.log(readVersion());
		process.exit(0);
	}

	if (!existsSync(appPath)) {
		console.error(`Atomic startup error: missing app bundle at ${appPath}`);
		process.exit(1);
	}

	(globalThis as Record<symbol, unknown>)[INTERNAL_INTERCOM_BROKER_RELAY_CAPABILITY] = true;
	void import(pathToFileURL(appPath).href);
}
