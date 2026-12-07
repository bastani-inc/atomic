import { type LongTimeout, setWallTimeoutAt } from "@bastani/atomic-timers";
import type { ToolGroupRole } from "./tool-block.ts";
import { blockRenderTime } from "./transcript-block-clicks.ts";

/** Longest a finished call's images wait for the calls it may be grouped with (Nielsen's 1 s limit for flow). */
export const IMAGE_HOLD_MAX_MS = 1_000;
/** Shortest time images stay on screen before a group folds them away, so they never flash. */
export const IMAGE_MIN_VISIBLE_MS = 500;

const STANDALONE: ToolGroupRole = { kind: "standalone" };

/**
 * Decides when a tool row draws its images and when it folds into its group, so that images never flash.
 *
 * A finished call whose group may still change (`provisional`) holds its images until that is settled or
 * {@link IMAGE_HOLD_MAX_MS} has passed. A row that has drawn images keeps drawing them on their own for at least
 * {@link IMAGE_MIN_VISIBLE_MS} before a group folds it. Expanding or collapsing the row always applies at once.
 */
export class ToolImageHold {
	private role: ToolGroupRole = STANDALONE;
	private provisional = false;
	private expanded = false;
	private hasImages = false;
	private arrivedAt: number | undefined;
	private placedAt: number | undefined;
	private foldDeferredUntil: number | undefined;
	/** Set by a host that decides the hold itself, such as the chat an isolated engine renders rows for. */
	private given: boolean | undefined;
	private timer: LongTimeout | undefined;
	private disposed = false;
	private readonly changed: () => void;

	constructor(changed: () => void) {
		this.changed = changed;
	}

	setRole(role: ToolGroupRole): void {
		const now = blockRenderTime();
		if (role.kind === "standalone") this.foldDeferredUntil = undefined;
		else if (
			this.role.kind === "standalone" &&
			!this.expanded &&
			this.placedAt !== undefined &&
			this.imagesShown(now) &&
			now < this.placedAt + IMAGE_MIN_VISIBLE_MS
		)
			this.foldDeferredUntil = this.placedAt + IMAGE_MIN_VISIBLE_MS;
		this.role = role;
		this.update(now);
	}

	setProvisional(provisional: boolean): void {
		if (this.provisional === provisional) return;
		this.provisional = provisional;
		this.update(blockRenderTime());
	}

	setImages(hasImages: boolean): void {
		if (this.hasImages === hasImages) return;
		const now = blockRenderTime();
		if (hasImages) this.arrivedAt ??= now;
		this.hasImages = hasImages;
		this.update(now);
	}

	setRowExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.foldDeferredUntil = undefined;
		this.update(blockRenderTime());
	}

	/**
	 * Takes a row's whole state at once, as a chat that draws rows again from their entries sees it: a fold is applied
	 * before an expansion, so that a collapse seen in the same frame ends any deferral the fold started.
	 */
	observe(state: {
		readonly images: boolean;
		readonly provisional: boolean;
		readonly role: ToolGroupRole;
		readonly expanded: boolean;
	}): void {
		this.setImages(state.images);
		this.setProvisional(state.provisional);
		this.setRole(state.role);
		this.setRowExpanded(state.expanded);
	}

	/** Lets the host decide whether the images are held; the row then draws the role it is given as it is. */
	give(held: boolean): void {
		this.given = held;
		this.foldDeferredUntil = undefined;
		this.clearTimer();
	}

	/** The role to draw: the group's role, or the row on its own while its images keep their minimum time on screen. */
	drawnRole(now = blockRenderTime()): ToolGroupRole {
		if (this.given !== undefined || this.expanded) return this.role;
		return this.foldDeferredUntil !== undefined && now < this.foldDeferredUntil ? STANDALONE : this.role;
	}

	imagesHeld(now = blockRenderTime()): boolean {
		if (this.given !== undefined) return this.given;
		return (
			this.hasImages &&
			!this.expanded &&
			this.provisional &&
			this.placedAt === undefined &&
			this.arrivedAt !== undefined &&
			now < this.arrivedAt + IMAGE_HOLD_MAX_MS &&
			this.drawnRole(now).kind === "standalone"
		);
	}

	/** The row drew its images: they now keep their minimum time on screen before a group folds them. */
	noteDrawn(now = blockRenderTime()): void {
		if (this.given !== undefined || this.placedAt !== undefined || !this.imagesShown(now)) return;
		this.placedAt = now;
	}

	dispose(): void {
		this.disposed = true;
		this.clearTimer();
	}

	private imagesShown(now: number): boolean {
		if (!this.hasImages) return false;
		return this.expanded || (this.drawnRole(now).kind === "standalone" && !this.imagesHeld(now));
	}

	private update(now: number): void {
		if (this.disposed || this.given !== undefined) return;
		this.clearTimer();
		const deadline = this.nextDeadline(now);
		if (deadline === undefined) return;
		this.timer = setWallTimeoutAt(
			() => {
				this.timer = undefined;
				this.update(blockRenderTime());
				this.changed();
			},
			deadline,
			{ ref: false },
		);
	}

	private nextDeadline(now: number): number | undefined {
		if (this.foldDeferredUntil !== undefined && now < this.foldDeferredUntil) return this.foldDeferredUntil;
		if (this.imagesHeld(now) && this.arrivedAt !== undefined) return this.arrivedAt + IMAGE_HOLD_MAX_MS;
		return undefined;
	}

	private clearTimer(): void {
		this.timer?.clear();
		this.timer = undefined;
	}
}

const imageHolds = new WeakMap<object, ToolImageHold>();

export function registerImageHold(row: object, hold: ToolImageHold): void {
	imageHolds.set(row, hold);
}

/** The image hold of a tool row, for the group tracker's sink and the isolated engine; undefined for other rows. */
export function imageHoldOf(row: object): ToolImageHold | undefined {
	return imageHolds.get(row);
}
