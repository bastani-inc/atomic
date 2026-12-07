import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcClient } from "../src/modes/rpc/rpc-client.js";

/**
 * Engine children for these tests run their shutdown only when their stdin ends, and install no SIGTERM handler.
 * A signal therefore ends them at once, which is what every signal does to a process on Windows: on Linux and macOS
 * these tests reproduce the Windows behaviour under a Windows `process.platform`.
 */
export type EngineBehavior =
	| "shuts-down"
	| "hangs-in-shutdown"
	| "never-ready"
	| "reports-then-lingers"
	| "ignores-sigterm"
	| "shuts-down-on-sigterm"
	| "names-its-signal"
	| "console-closes-in-shutdown";

export const tempDirs: string[] = [];

export const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

export const realTmpdir = tmpdir();

export const TEMP_ENV_KEYS = ["TMPDIR", "TMP", "TEMP"] as const;

export const savedTempEnv = TEMP_ENV_KEYS.map((key) => [key, process.env[key]] as const);

/** How long an engine that shuts down on SIGTERM takes to. */
export const SIGTERM_SHUTDOWN_MS = 300;

/** How often the test polls for a file to change. */
export const POLL_MS = 10;

/** Longer than any test here; a child left behind by a failed test exits by then. */
export const CHILD_LIFETIME_MS = 120_000;

export function startEngine(behavior: EngineBehavior): { client: RpcClient; record: string; started: string } {
	const dir = mkdtempSync(join(realTmpdir, "atomic-graceful-engine-stop-"));
	tempDirs.push(dir);
	const record = join(dir, "shutdown");
	const started = join(dir, "started");
	const script = join(dir, "engine.mjs");
	writeFileSync(
		script,
		`import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
// Tell the test where the host writes the guardian's stop file.
export const bootstrap = process.argv[process.argv.indexOf("--internal-engine-bootstrap") + 1];
writeFileSync(${JSON.stringify(started)}, JSON.parse(readFileSync(bootstrap, "utf8")).guardFile);
if (${JSON.stringify(behavior)} === "ignores-sigterm") {
	// As an engine busy in a tool that does not end on SIGTERM; in place before the engine says it is ready.
	process.on("SIGTERM", () => appendFileSync(${JSON.stringify(record)}, "SIGTERM ignored\\n"));
}
if (${JSON.stringify(behavior)} === "names-its-signal") {
	for (const signal of ["SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			appendFileSync(${JSON.stringify(record)}, signal + "\\n");
			process.exit(0);
		});
	}
}
if (${JSON.stringify(behavior)} === "shuts-down-on-sigterm") {
	// As an engine whose extensions take a moment to shut down.
	process.on("SIGTERM", () => setTimeout(() => process.exit(0), ${SIGTERM_SHUTDOWN_MS}));
}
if (${JSON.stringify(behavior)} !== "never-ready") {
	process.stdout.write(JSON.stringify({ type: "engine_ready", protocolVersion: 4, pid: process.pid }) + "\\n");
}
process.stdin.on("end", () => {
	appendFileSync(${JSON.stringify(record)}, "shutdown started\\n");
	if (${JSON.stringify(behavior)} === "hangs-in-shutdown") return;
	if (${JSON.stringify(behavior)} === "console-closes-in-shutdown") {
		// As an engine whose Windows console closes while a quit stops it: it says so, then exits.
		process.stdout.write(JSON.stringify({ type: "engine_console_closed" }) + "\\n", () => process.exit(0));
		return;
	}
	appendFileSync(${JSON.stringify(record)}, "shutdown finished\\n");
	if (${JSON.stringify(behavior)} === "reports-then-lingers") {
		// As an engine whose runtime still writes its compile cache after its last exit handler.
		process.stdout.write(JSON.stringify({ type: "engine_shutdown_complete" }) + "\\n");
		return;
	}
	process.exit(0);
});
process.stdin.resume();
// Bounds the life of a child a failed test leaves behind.
setTimeout(() => process.exit(0), ${CHILD_LIFETIME_MS});
`,
	);
	const client = new RpcClient({
		cliPath: script,
		runtimeExecutable: process.execPath,
		interactiveEngine: { onDiagnostic: () => {} },
	});
	return { client, record, started };
}

export async function stopOnWindows(
	client: RpcClient,
	options?: { graceful?: boolean; hostSignaled?: boolean },
): Promise<number> {
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	const startedAt = performance.now();
	try {
		await client.stop(options);
	} finally {
		Object.defineProperty(process, "platform", platform);
	}
	return performance.now() - startedAt;
}

export function readRecord(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}
