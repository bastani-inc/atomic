import { type AsyncScope, asyncScope } from "../async-scope.ts";
import { withBuiltinDiagnostics } from "../builtin-diagnostics.ts";
import {
	drainSessionWork,
	hasCallingSessionWork,
	onSessionQuit,
	sessionLifetime,
	trackSessionWork,
	watchSessionQuit,
} from "../session-lifecycle-work.ts";
import { hostInputError } from "./host-input.js";
import { STALE_EXTENSION_CONTEXT_MESSAGE } from "./stale-context.ts";
import type { ExtensionRuntime } from "./types.ts";

// Runtime objects can cross the built/source loader boundary. Keep the binding on
// the actual generation, not in a module-local owner map or the shared event bus.
const workBinding = Symbol.for("atomic.extension-work.v1");
interface WorkBinding {
	sealed: boolean;
	cleanup: AsyncScope<{ active: boolean }>;
	revoked?: boolean;
	run<T>(operation: () => Promise<T>): Promise<T>;
	drain(): Promise<void>;
	signal(): AbortSignal;
	/** Absent on a binding made by an earlier version of this module. */
	onQuit?(stop: () => void): () => void;
	/** Absent on a binding made by an earlier version of this module. */
	watchQuit?(watcher: () => void): () => void;
}
type OwnedRuntime = ExtensionRuntime & { [workBinding]?: WorkBinding };

export function bindExtensionWork(runtime: ExtensionRuntime, owner: object): void {
	(runtime as OwnedRuntime)[workBinding] ??= {
		sealed: false,
		cleanup: asyncScope<{ active: boolean }>(),
		run: (operation) => trackSessionWork(owner, () => trackSessionWork(runtime, operation)),
		drain: () => drainSessionWork(runtime),
		signal: () => sessionLifetime(owner),
		onQuit: (stop) => onSessionQuit(owner, stop),
		watchQuit: (watcher) => watchSessionQuit(owner, watcher),
	};
}

/**
 * Runs `stop` once the session that owns this runtime's work starts to quit; returns the unregistration. A binding an
 * earlier version made cannot tell, and `stop` then never runs.
 */
export function onExtensionSessionQuit(runtime: ExtensionRuntime, stop: () => void): () => void {
	const binding = (runtime as OwnedRuntime)[workBinding];
	if (!binding) return onSessionQuit(runtime, stop);
	return binding.onQuit?.(stop) ?? (() => {});
}

/** Whether the caller runs inside this runtime's shutdown handlers (`session_shutdown`). */
export function inExtensionCleanup(runtime: ExtensionRuntime): boolean {
	return (runtime as OwnedRuntime)[workBinding]?.cleanup.getStore()?.active === true;
}

export function extensionSessionSignal(runtime: ExtensionRuntime): AbortSignal {
	return (runtime as OwnedRuntime)[workBinding]?.signal() ?? sessionLifetime(runtime);
}

/**
 * Runs `watcher` once the session that owns this runtime's work starts to quit, before it closes its tasks; a reload
 * or a replacement doesn't run it. Returns the unregistration, or undefined for a binding an earlier version made.
 */
export function watchExtensionSessionQuit(runtime: ExtensionRuntime, watcher: () => void): (() => void) | undefined {
	const binding = (runtime as OwnedRuntime)[workBinding];
	return binding ? binding.watchQuit?.(watcher) : watchSessionQuit(runtime, watcher);
}

export function sealExtensionWork(runtime: ExtensionRuntime): void {
	const binding = (runtime as OwnedRuntime)[workBinding];
	if (binding) binding.sealed = true;
}

export function resumeExtensionWork(runtime: ExtensionRuntime): void {
	const binding = (runtime as OwnedRuntime)[workBinding];
	if (binding) binding.sealed = false;
}

export function extensionWorkOpen(runtime: ExtensionRuntime): boolean {
	return !(runtime as OwnedRuntime)[workBinding]?.sealed;
}

export function trackExtensionWork<T>(runtime: ExtensionRuntime, operation: () => Promise<T>): Promise<T> {
	return withBuiltinDiagnostics(
		runtime,
		() => (runtime as OwnedRuntime)[workBinding]?.run(operation) ?? trackSessionWork(runtime, operation),
	);
}

export async function drainExtensionWork(runtime: ExtensionRuntime): Promise<void> {
	await ((runtime as OwnedRuntime)[workBinding]?.drain() ?? drainSessionWork(runtime));
}

/** Cleanup may inspect its retired resources, but cannot act on a successor. */
export function assertExtensionAction(runtime: ExtensionRuntime): void {
	const binding = (runtime as OwnedRuntime)[workBinding];
	if (binding?.revoked) throw new Error(STALE_EXTENSION_CONTEXT_MESSAGE);
	if (binding?.sealed && !binding.cleanup.getStore()?.active && !hasCallingSessionWork(runtime))
		throw hostInputError("SessionClosed");
}

export function isRetiredExtensionCleanup(runtime: ExtensionRuntime): boolean {
	const binding = (runtime as OwnedRuntime)[workBinding];
	return !!binding?.revoked && !!binding.cleanup.getStore()?.active;
}

/** Revoke capabilities without releasing resources still owned by admitted callbacks. */
export function revokeExtensionAuthority(runtime: ExtensionRuntime): void {
	const binding = (runtime as OwnedRuntime)[workBinding];
	if (!binding || binding.revoked) return;
	binding.revoked = true;
	const assertActive = runtime.assertActive.bind(runtime);
	runtime.assertActive = () => {
		assertActive();
		if (!binding.cleanup.getStore()?.active) throw new Error(STALE_EXTENSION_CONTEXT_MESSAGE);
	};
}

export async function runExtensionCleanup<T>(runtime: ExtensionRuntime, operation: () => Promise<T>): Promise<T> {
	const binding = (runtime as OwnedRuntime)[workBinding];
	if (!binding) return operation();
	const scope = { active: true };
	try {
		return await binding.cleanup.run(scope, operation);
	} finally {
		scope.active = false;
	}
}
