/**
 * Engine-side queue for render work no keystroke waits on: widget repaints and transcript rows (tool cards and
 * custom messages) whose state streamed in.
 *
 * Interactive work never enters it. Keyboard input and the frames of open dialogs and other custom UIs are handled
 * as soon as their lines arrive, so they run ahead of everything queued here.
 *
 * Each job is keyed by the component it repaints. A newer job for a queued key replaces the queued one in place:
 * the host keeps only a component's newest frame, so the older render would be wasted work. Keeping the original
 * position stops a fast-updating component from starving the rest.
 *
 * Jobs run one per event-loop turn. Terminal input that arrives behind a burst of background renders therefore
 * waits for at most one of them, however many are queued.
 */
import { sleepFor } from "@bastani/atomic-timers";
import { type Terminal, TuiMainScreen, type TuiStopOptions } from "@bastani/atomic-tui";
import { getAgentDir } from "../../config.js";
import { yieldToEventLoop } from "../../utils/event-loop.ts";

const SLOW_RENDER_THRESHOLD_MS = 16;
const MAX_SLOW_RENDER_COOLDOWN_MS = 100;

function waitTimerCooldown(ms: number): Promise<void> {
	return sleepFor(ms, { ref: false });
}

export interface BackgroundRenderLaneOptions {
	readonly slowThresholdMs?: number;
	readonly maxCooldownMs?: number;
	readonly waitCooldown?: (ms: number) => Promise<void>;
	readonly now?: () => number;
}

export class BackgroundRenderLane {
	private readonly pending = new Map<string, () => void>();
	private draining = false;
	private cooldownUntil = 0;
	private readonly yieldTurn: () => Promise<void>;
	private readonly slowThresholdMs: number;
	private readonly maxCooldownMs: number;
	private readonly waitCooldown: (ms: number) => Promise<void>;
	private readonly now: () => number;

	constructor(yieldTurn: () => Promise<void> = yieldToEventLoop, options: BackgroundRenderLaneOptions = {}) {
		this.yieldTurn = yieldTurn;
		this.slowThresholdMs = options.slowThresholdMs ?? SLOW_RENDER_THRESHOLD_MS;
		this.maxCooldownMs = options.maxCooldownMs ?? MAX_SLOW_RENDER_COOLDOWN_MS;
		this.waitCooldown =
			options.waitCooldown ?? (yieldTurn === yieldToEventLoop ? waitTimerCooldown : () => yieldTurn());
		this.now = options.now ?? (() => performance.now());
	}

	/**
	 * Queue `job` as the render for `key`, replacing a queued render of the same key.
	 * A job must report its own failures; it must not throw.
	 */
	schedule(key: string, job: () => void): void {
		this.pending.set(key, job);
		if (this.draining) return;
		this.draining = true;
		void this.drain();
	}

	/** Drop the queued render for `key`, if any. */
	cancel(key: string): void {
		this.pending.delete(key);
	}

	/** Renders waiting to run. */
	get size(): number {
		return this.pending.size;
	}

	private async drain(): Promise<void> {
		try {
			while (this.pending.size > 0) {
				const remainingCooldown = this.cooldownUntil - this.now();
				if (remainingCooldown > 0) {
					await this.waitCooldown(Math.ceil(remainingCooldown));
				} else {
					await this.yieldTurn();
				}
				const next = this.pending.entries().next();
				if (next.done === true) return;
				const [key, job] = next.value;
				this.pending.delete(key);
				const startedAt = this.now();
				try {
					job();
				} catch {}
				const finishedAt = this.now();
				const elapsedMs = finishedAt - startedAt;
				if (elapsedMs >= this.slowThresholdMs) {
					this.cooldownUntil = finishedAt + Math.min(this.maxCooldownMs, Math.ceil(elapsedMs));
				}
			}
		} finally {
			this.draining = false;
		}
	}
}

/**
 * Headless pi-tui screen for a background component in the engine.
 *
 * Its frames are never shown: a frame only tells the engine whether the component's output changed, and so whether
 * to ask the host to repaint it. That check renders the whole component, so it runs on the background lane instead
 * of in pi-tui's render timer, where it would run ahead of queued keyboard input. pi-tui still coalesces and
 * throttles the requests, and the lane coalesces the checks it has not run yet.
 */
export class BackgroundRenderTui extends TuiMainScreen {
	private readonly lane: BackgroundRenderLane;
	private readonly laneKey: string;
	private readonly onRenderError: ((error: unknown) => void) | undefined;
	private readonly held: (() => boolean) | undefined;

	/**
	 * While `held` answers true the screen skips its checks: the host already knows the component changed and asks for
	 * its frame when it draws it, so another check could only repeat that.
	 */
	constructor(
		terminal: Terminal,
		lane: BackgroundRenderLane,
		laneKey: string,
		onRenderError?: (error: unknown) => void,
		held?: () => boolean,
	) {
		super(terminal, undefined, getAgentDir());
		this.lane = lane;
		this.laneKey = laneKey;
		this.onRenderError = onRenderError;
		this.held = held;
	}

	override stop(options?: TuiStopOptions): void {
		this.lane.cancel(this.laneKey);
		super.stop(options);
	}

	protected override doRender(): void {
		if (this.held?.() === true) return;
		this.lane.schedule(this.laneKey, () => {
			if (this.held?.() === true) return;
			try {
				super.doRender();
			} catch (error) {
				this.onRenderError?.(error);
			}
		});
	}
}
