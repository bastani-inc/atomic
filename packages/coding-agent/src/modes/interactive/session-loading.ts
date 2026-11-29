import { Container, type TUI } from "@bastani/atomic-tui";
import { withHistoryLoadObserver } from "../../core/storage/session/history-load-observer.js";
import { SessionLoadingStatus } from "./components/session-loading-status.js";
import type { InteractiveModeBase } from "./interactive-mode-base.js";

/** The newest visible operation takes the row, even if startup or a prior operation is still settling. */
class SessionLoadingDock extends Container {
	override render(width: number): string[] {
		for (let i = this.children.length - 1; i >= 0; i--) {
			const rows = this.children[i]?.render(width);
			if (rows?.length) return rows;
		}
		return [];
	}
}

const docks = new WeakMap<object, SessionLoadingDock>();

export function sessionLoadingDock(mode: object): Container {
	let dock = docks.get(mode);
	if (!dock) {
		dock = new SessionLoadingDock();
		docks.set(mode, dock);
	}
	return dock;
}

type SessionLoadingHost = Pick<InteractiveModeBase, "isShuttingDown" | "tuiStarted"> & {
	ui: Pick<TUI, "requestRender">;
};

export function withSessionLoading<T>(
	mode: SessionLoadingHost,
	label: string,
	run: (onProgress?: (message: string) => void) => Promise<T>,
): Promise<T> {
	if (!mode.tuiStarted || mode.isShuttingDown) return run();
	const dock = sessionLoadingDock(mode);
	const status = new SessionLoadingStatus(() => mode.ui.requestRender(), label);
	dock.addChild(status);
	status.begin();
	return withHistoryLoadObserver(
		(entries) => status.phase(`Reading ${entries.toLocaleString()} history entries`),
		async () => {
			try {
				return await run(status.phase);
			} finally {
				status.done();
				dock.removeChild(status);
			}
		},
	);
}

export function stopSessionLoading(mode: object): void {
	const dock = docks.get(mode);
	if (!dock) return;
	for (const child of dock.children) {
		if (child instanceof SessionLoadingStatus) child.done();
	}
	dock.clear();
}
