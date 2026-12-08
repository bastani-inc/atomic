#!/usr/bin/env node
/**
 * CLI entry point for the refactored coding agent.
 * Uses main.ts with AgentSession and new mode modules.
 *
 * Test with: bun src/cli.ts [args...]
 *
 * Deliberately keeps the static entry graph to the Node.js version check, config,
 * compile-cache support, attribution, and the disabled-by-default lifecycle seam. The full CLI graph
 * loads dynamically so metadata fast paths (for example `--version`) skip it.
 */
// First: an older Node.js stops here with a message naming the version Atomic needs.
import "./node-version-check.ts";
import { startupNodeOptions } from "@bastani/atomic-codemode/node-options";
import { APP_NAME, getPackageDir, VERSION } from "./config.js";
import { installLifecycleTraceFromEnv, markLifecycleTiming } from "./core/lifecycle-timings.ts";
import { engineHeapRuntimeArgsForHost } from "./modes/interactive-engine/engine-heap.ts";
import { ATOMIC_AI_AGENT } from "./utils/agent-attribution.ts";
import {
	COMPILE_CACHE_ENGINE_WARMUP_ENV,
	compileCacheDeferral,
	enablePersistentCompileCache,
	flushPersistentCompileCache,
} from "./utils/compile-cache.ts";
import { warmCompileCache } from "./utils/compile-cache-warmup-host.ts";
import { headlessHeapRelaunchArgs, isHeadlessInvocation, relaunchWithHeap } from "./utils/heap-relaunch.ts";
import { noteInheritedHangup } from "./utils/inherited-hangup.js";
import {
	hasInteractiveEngineBootstrapArg,
	INTERACTIVE_ENGINE_PREWARM_FLAG,
	INTERACTIVE_ENGINE_PREWARM_NO_DATABASE,
} from "./utils/interactive-engine-bootstrap.ts";
import { isPlainInteractiveSessionInvocation } from "./utils/interactive-invocation.ts";
import { startStartupPrefetch } from "./utils/startup-prefetch.js";
import { updatedInstallError } from "./utils/updated-install.ts";

// Read by nothing here. A process of 0.10.4 that an in-place update caught imports them from the shared file holding this
// entry's startup modules, so the build keeps them in that file's exports.
export { COMPILE_CACHE_ENGINE_MATCH_HOST_ENV } from "./utils/compile-cache.ts";
export { engineCompileCacheMatchHostEnv } from "./utils/compile-cache-deferral.ts";

installLifecycleTraceFromEnv();
markLifecycleTiming("process-entry");

const args = process.argv.slice(2);
// A prewarmed engine child loads the application now and learns its arguments from its host afterwards.
const prewarmedEngine = args[0] === INTERACTIVE_ENGINE_PREWARM_FLAG;
const engineChild = prewarmedEngine || hasInteractiveEngineBootstrapArg(args);
const terminal = { stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true };

const engineCacheWarmedByHost = process.env[COMPILE_CACHE_ENGINE_WARMUP_ENV] === "1";
delete process.env[COMPILE_CACHE_ENGINE_WARMUP_ENV];
// An interactive session, and the engine of one that warms the engine's cache, leave a cold compile cache to a helper
// instead of writing it when they exit.
enablePersistentCompileCache({
	interactive: engineChild ? engineCacheWarmedByHost : isPlainInteractiveSessionInvocation(args, terminal),
	build: VERSION,
});
// A session that ends before it starts its compile-cache helpers starts them as it exits; they outlive it.
if (compileCacheDeferral() && !engineChild) {
	process.once("exit", () => warmCompileCache(engineHeapRuntimeArgsForHost(true)));
}

process.title = APP_NAME;
process.env[`${APP_NAME.toUpperCase()}_CODING_AGENT`] = "true";
process.env.AI_AGENT = ATOMIC_AI_AGENT;
process.emitWarning = (() => {}) as typeof process.emitWarning;

/**
 * Until the session's interface handles failures, an interactive session's start reports an exception nothing catches
 * or a rejected promise nothing handles itself: with exit status 1, redacted, on the screen the user returns to (#8016).
 * The handlers are this entry's own code, sharing their state with `cli/startup-failures.ts` through the process: a
 * module this entry loaded for them would change the files a running process of an earlier release imports from this
 * installation. A rejection another listener claims, or one `--unhandled-rejections` keeps alive, is left as it is, as
 * `utils/unhandled-rejections.ts` decides for the session.
 */
function handleStartupFailures(): void {
	const holder = globalThis as { [key: symbol]: unknown };
	const key = Symbol.for("atomic.startup-failures");
	holder[key] ??= { claimed: false };
	const state = holder[key] as { claimed: boolean; release?: () => void; beforeReport?: () => void };
	if (state.release !== undefined) return;
	const fail = (error: unknown) => {
		if (state.claimed) return;
		state.claimed = true;
		process.exitCode = 1;
		try {
			state.beforeReport?.();
		} catch {
			// The report is printed all the same.
		}
		void import("./cli/settings-startup.ts").then(
			({ exitOnUnhandledStartupFailure }) => exitOnUnhandledStartupFailure(error),
			() => {
				console.error(
					"Error: Atomic failed to start, and its report could not load. Start Atomic again; if it fails the same way, install it again.",
				);
				process.exit(1);
			},
		);
	};
	const owner = Symbol.for("atomic.unhandled-rejection-owner");
	const onRejection = (reason: unknown, rejected: Promise<unknown>) => {
		for (const listener of process.listeners("unhandledRejection")) {
			if (listener === onRejection) continue;
			const owns = (listener as { [owner]?: (promise: Promise<unknown>, reason: unknown) => boolean })[owner];
			if (typeof owns !== "function" || owns(rejected, reason)) return;
		}
		let mode = "throw";
		for (const option of startupNodeOptions())
			if (option.name === "--unhandled-rejections" && option.value !== undefined) mode = option.value;
		if (mode === "none" || mode === "warn") return;
		if (mode === "warn-with-error-code") {
			process.exitCode = 1;
			return;
		}
		fail(reason);
	};
	process.on("uncaughtException", fail);
	process.on("unhandledRejection", onRejection);
	state.release = () => {
		process.off("uncaughtException", fail);
		process.off("unhandledRejection", onRejection);
	};
}
if (!engineChild && isPlainInteractiveSessionInvocation(args, terminal)) handleStartupFailures();

if (args[0] === "--version" || args[0] === "-v") {
	console.log(VERSION);
	process.exit(0);
}

// A run without a terminal started under `nohup` keeps SIGHUP ignored; read that before anything listens for it.
if (!prewarmedEngine && isHeadlessInvocation(args, terminal)) noteInheritedHangup();
const heapArgs = prewarmedEngine ? [] : headlessHeapRelaunchArgs(args);
if (heapArgs.length > 0) {
	relaunchWithHeap(heapArgs, args);
} else {
	// An interactive host starts its engine child first, so the child loads the application while this process does;
	// a prewarmed child loads it while it waits for its arguments.
	const interactiveHost = !prewarmedEngine && terminal.stdinIsTTY && terminal.stdoutIsTTY;
	// Read the files an interactive session loads ahead of the module loader, in parallel: on a cold start each one is
	// scanned by an antivirus when first opened. This also covers the engine child, which loads the same files.
	if (interactiveHost && isPlainInteractiveSessionInvocation(args, terminal)) startStartupPrefetch(getPackageDir());
	const prewarm =
		prewarmedEngine || interactiveHost ? import("./modes/interactive-engine/engine-prewarm.ts") : undefined;
	// A session's database opens on a thread of its own: start that thread now, while the modules load.
	// Plain interactive launches without CLI/env storage overrides stay on the zero-import fast path;
	// headless/print/RPC runs and storage-overridden invocations resolve through the full CLI/storage parser.
	let mainStarted = false;
	const fastSpareDatabase = prewarmedEngine
		? args[1] !== INTERACTIVE_ENGINE_PREWARM_NO_DATABASE
		: isPlainInteractiveSessionInvocation(args, terminal) &&
			!args.some(
				(arg) =>
					arg === "--no-session" || arg === "--session-dir" || arg === "--storage" || arg === "--storage-file",
			) &&
			!process.env.ATOMIC_STORAGE &&
			!process.env.ATOMIC_SESSIONS_STORAGE &&
			!process.env.ATOMIC_CODING_AGENT_SESSION_DIR &&
			!process.env.ATOMIC_SESSION_DIR &&
			!process.env.ATOMIC_PROFILE &&
			!process.env.ATOMIC_TEAM_URL;
	if (fastSpareDatabase || !prewarmedEngine) {
		void import("./core/storage/node-sqlite-thread.js").then(
			({ ThreadConnection }) => {
				if (mainStarted) return;
				if (fastSpareDatabase) ThreadConnection.startSpare();
				else return ThreadConnection.startSpareIfSqlNeeded(args, terminal, () => !mainStarted);
			},
			() => {},
		);
	}
	const prewarmed = interactiveHost
		? prewarm!.then(({ prewarmInteractiveEngineForArgs }) => prewarmInteractiveEngineForArgs(args)).catch(() => {})
		: Promise.resolve();
	const mainArgs = prewarmedEngine
		? prewarm!.then(({ readPrewarmedEngineArgs }) => readPrewarmedEngineArgs())
		: Promise.resolve(args);
	// A prewarmed child lets `engine-prewarm` load and announce readiness on stdout before starting the main graph import,
	// so the host receives the verified build identity well before engine handover.
	const started = prewarmedEngine
		? prewarm!.catch(() => {})
		: interactiveHost && isPlainInteractiveSessionInvocation(args, terminal)
			? prewarmed
					.then(() => import("./modes/interactive/startup-shell-eligibility.ts"))
					.then(async ({ planStartupShell }) => {
						const plan = planStartupShell(args, process.cwd());
						if (!plan) return;
						const [shell, startupFailures] = await Promise.all([
							import("./modes/interactive/startup-shell.ts"),
							import("./cli/settings-startup.ts"),
						]);
						shell.startStartupShell(plan);
						void startupFailures.loadStartupFailureRedaction().catch(() => {});
						// While it shows, the rest loads in stages with turns of the event loop between, so it keeps
						// answering keys: one import would run the whole module graph without a turn.
						if (shell.startupShellTerminal() !== undefined)
							await (await import("./utils/startup-stages.ts")).loadStartupStages();
					})
					.catch(() => {})
			: prewarmed;
	let adopted = false;
	void mainArgs.then(() => {
		adopted = true;
	});
	// No top-level await: the compiled binary is built with --bytecode (CJS),
	// which forbids TLA anywhere in the bundled graph.
	void started
		.then(() => {
			const loaded = Promise.all([
				import("./core/http-dispatcher.ts"),
				import("./main.ts"),
				import("./cli/settings-startup.ts"),
			]);
			// A prewarmed child asked to write its compile cache does it once loaded, while it waits for its host, and not
			// once its host has taken it over: then it starts its session at once and writes the cache as it exits.
			if (prewarmedEngine)
				void Promise.all([loaded, prewarm!]).then(([[, mainModule], module]) => {
					const flags = module as {
						INTERACTIVE_ENGINE_PREWARM_WRITE_CACHE_FLAG?: string;
						prewarmHostArguments?: (argv: readonly string[]) => string[] | undefined;
					};
					const flag = flags.INTERACTIVE_ENGINE_PREWARM_WRITE_CACHE_FLAG;
					if (!adopted && flag !== undefined && args.includes(flag)) flushPersistentCompileCache();
					if (!adopted) {
						const prewarmRpc = (mainModule as { prewarmInteractiveEngineRpcMode?: () => Promise<void> })
							.prewarmInteractiveEngineRpcMode;
						if (typeof prewarmRpc === "function") void prewarmRpc().catch(() => {});
					}
					// The api of the model the settings select, read with the arguments its host was started with.
					const hostArgs = flags.prewarmHostArguments?.(args);
					if (!adopted && hostArgs !== undefined) {
						const prewarmApi = (
							mainModule as { prewarmHostDefaultModelApi?: (hostArgs: readonly string[]) => Promise<void> }
						).prewarmHostDefaultModelApi;
						if (typeof prewarmApi === "function") void prewarmApi(hostArgs).catch(() => {});
					}
				});
			return Promise.all([loaded, mainArgs]);
		})
		.then(([[{ configureHttpDispatcher }, { main }, { exitOnStartupFailure }], runArgs]) => {
			mainStarted = true;
			configureHttpDispatcher();
			main(runArgs).catch(exitOnStartupFailure);
		})
		// An update that replaced the installation while this process started leaves modules that no longer load: say
		// to start again instead of failing with the runtime's error. Any other failure is reported as a failed startup:
		// left to the runtime, it would be a rejection nothing handles (#8016). Without the module that reports it, only
		// a fixed message is printed, since nothing could check the error for credentials.
		.catch(async (error: unknown) => {
			const updated = await updatedInstallError(error, APP_NAME).catch(() => undefined);
			const startupFailures = await import("./cli/settings-startup.ts").catch(() => undefined);
			if (startupFailures !== undefined) return startupFailures.exitOnStartupFailure(updated ?? error);
			console.error(
				`Error: ${APP_NAME} failed to start: ${updated ? "it was updated while it started; start it again" : "its files could not be loaded; install it again"}.`,
			);
			process.exit(1);
		});
}
