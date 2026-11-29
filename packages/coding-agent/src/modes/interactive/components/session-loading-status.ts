import {
	type Component,
	replaceControlCharacters,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "@bastani/atomic-tui";
import { theme } from "../theme/global-theme.ts";
import { atomicWorkingGlyph, watchAtomicWorkingClock } from "./atomic-working-status.ts";

export const SESSION_LOADING_DELAY_MS = 400;

/** A transient dock row, also painted before the interactive renderer owns the terminal. */
export class SessionLoadingStatus implements Component {
	private delay: ReturnType<typeof setTimeout> | undefined;
	private stopClock: (() => void) | undefined;
	private visible = false;
	private message = "";
	private detail: string | undefined;
	private readonly requestRender: () => void;
	private readonly label: string;

	constructor(requestRender: () => void, label = "Loading session") {
		this.requestRender = requestRender;
		this.label = label;
	}

	begin(prepare?: () => void): void {
		if (this.delay || this.visible) return;
		this.delay = setTimeout(() => {
			this.delay = undefined;
			prepare?.();
			this.visible = true;
			if (theme.getStyleLevel() > 1 && process.env.ATOMIC_REDUCED_MOTION !== "1") {
				this.stopClock = watchAtomicWorkingClock(this.requestRender);
			}
			this.requestRender();
		}, SESSION_LOADING_DELAY_MS);
		this.delay.unref?.();
	}

	phase = (message: string): void => {
		if (message === this.message) return;
		this.message = message;
		this.detail = undefined;
		// A moving row picks up the newest detail on its next frame, without extra paints for progress events.
		if (this.visible && !this.stopClock) this.requestRender();
	};

	done(): void {
		clearTimeout(this.delay);
		this.delay = undefined;
		this.stopClock?.();
		this.stopClock = undefined;
		this.message = "";
		this.detail = undefined;
		if (!this.visible) return;
		this.visible = false;
		this.requestRender();
	}

	render(width: number): string[] {
		if (!this.visible || width <= 0) return [];
		const color = theme.getStyleLevel() > 1;
		const labelWidth = visibleWidth(this.label);
		const label = truncateToWidth(this.label, width, "…");
		const heading = color ? theme.fg("text", label) : label;
		// Keep the label, not the glyph or detail, when the pane is very narrow.
		if (width < labelWidth + 3) return [heading];
		const glyph = color ? atomicWorkingGlyph() : "∀";
		const columns = width - labelWidth - 3;
		this.detail ??= replaceControlCharacters(stripTerminalSequences(this.message)).replace(/\s+/g, " ").trim();
		const detail = this.detail ? ` · ${this.detail}` : "";
		// An orphaned “Reading…” or “Restoring…” is less useful than the stable label alone.
		const detailFits = detail && (visibleWidth(detail) <= columns || columns >= 20);
		if (!detailFits) return [` ${glyph} ${heading}`];
		const stage = truncateToWidth(detail, columns, "…");
		return [` ${glyph} ${heading}${color ? theme.fg("muted", stage) : stage}`];
	}

	invalidate(): void {}
}
