import { inspect } from "node:util";
import { startupNodeOptions } from "@bastani/atomic-codemode/node-options";

/**
 * The property of an `unhandledRejection` listener that says which rejections it handles: a function of the rejected
 * promise and its reason. A listener without one handles every rejection.
 */
export const UNHANDLED_REJECTION_OWNER = Symbol.for("atomic.unhandled-rejection-owner");

type RejectionOwner = (promise: Promise<unknown> | undefined, rejectionReason?: unknown) => boolean;

/** Whether an `unhandledRejection` listener other than `self` handles this rejection. */
export function hasUnhandledRejectionOwner(
	self: (reason: unknown, rejected: Promise<unknown>) => void,
	rejected: Promise<unknown>,
	reason: unknown,
): boolean {
	for (const candidate of process.listeners("unhandledRejection")) {
		if (candidate === self) continue;
		const owns = (candidate as { readonly [UNHANDLED_REJECTION_OWNER]?: RejectionOwner })[UNHANDLED_REJECTION_OWNER];
		if (typeof owns !== "function" || owns(rejected, reason)) return true;
	}
	return false;
}

/**
 * Whether a rejection nothing handles ends the process, as the runtime's `--unhandled-rejections` mode says: `warn`
 * and `none` leave it, and `warn-with-error-code` warns and sets exit status 1.
 */
export function shouldThrowUnhandledRejection(reason: unknown): boolean {
	let mode = "throw";
	for (const option of startupNodeOptions()) {
		if (option.name === "--unhandled-rejections" && option.value !== undefined) mode = option.value;
	}
	if (mode === "none" || mode === "warn") return false;
	if (mode === "warn-with-error-code") {
		process.emitWarning(
			inspect(reason, { customInspect: false, getters: false }),
			"UnhandledPromiseRejectionWarning",
		);
		process.exitCode = 1;
		return false;
	}
	return true;
}
