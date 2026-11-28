// Keep this separate from the startup chunk: older sessions can load it by the chunk's exact export-derived name.
const invokedLauncher = Symbol.for("atomic.split-launcher.invoked-executable");

export function getInvokedSplitLauncherPath(): string {
	const value = (globalThis as Record<symbol, unknown>)[invokedLauncher];
	return typeof value === "string" ? value : process.execPath;
}

export function setInvokedSplitLauncherPath(path: string): void {
	(globalThis as Record<symbol, unknown>)[invokedLauncher] = path;
}
