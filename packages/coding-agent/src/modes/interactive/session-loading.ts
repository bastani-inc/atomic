import { Container, type TUI } from "@bastani/atomic-tui";
import { withHistoryLoadObserver } from "../../core/storage/session/history-load-observer.js";
import { SessionLoadingStatus } from "./components/session-loading-status.js";
import type { InteractiveModeBase } from "./interactive-mode-base.js";

/** The newest visible operation takes the row, even if startup or a prior operation is still settling. */
export class SessionLoadingDock extends Container {
	override render(width: number): string[] {
		for (let i = this.children.length - 1; i >= 0; i--) {
			const rows = this.children[i]?.render(width);
			if (rows?.length) return rows;
		}
		return [];
	}
}

type SessionLoadingHost = Pick<InteractiveModeBase, "isShuttingDown" | "tuiStarted" | "sessionLoadingContainer"> & {
	ui: Pick<TUI, "requestRender">;
};

export async function withSessionLoading<T>(
	mode: SessionLoadingHost,
	label: string,
	run: (onProgress?: (message: string) => void) => Promise<T>,
): Promise<T> {
	if (!mode.tuiStarted || mode.isShuttingDown) return run();
	const status = new SessionLoadingStatus(() => mode.ui.requestRender(), label);
	mode.sessionLoadingContainer.addChild(status);
	status.begin();
	try {
		return await withHistoryLoadObserver(
			(entries) => status.phase(`Reading ${entries.toLocaleString()} history entries`),
			() => run(status.phase),
		);
	} finally {
		status.done();
		mode.sessionLoadingContainer.removeChild(status);
	}
}

export function stopSessionLoading(mode: SessionLoadingHost): void {
	for (const child of mode.sessionLoadingContainer.children) {
		if (child instanceof SessionLoadingStatus) child.done();
	}
	mode.sessionLoadingContainer.clear();
}
