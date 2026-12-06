import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { retryWhileWindowsHoldsNewFile } from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";

/** The waits between tries, recorded instead of sat through; a wait whose signal is stopped throws as it would. */
const waits = vi.hoisted(() => ({ delays: [] as number[] }));

vi.mock("@bastani/atomic-timers", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@bastani/atomic-timers")>();
	return {
		...actual,
		sleepFor: async (delayMs: number, options?: { readonly signal?: AbortSignal }) => {
			waits.delays.push(delayMs);
			options?.signal?.throwIfAborted();
		},
	};
});

const realPlatform = process.platform;
const FROM = join("C:", "images", ".atomic-clone-1.tmp");
const TO = join("C:", "images", "worktree.vhdx");

function onPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

beforeEach(() => {
	waits.delays = [];
	onPlatform("win32");
});

afterEach(() => {
	onPlatform(realPlatform);
});

/** A move that fails with `errors` in turn, then returns "moved"; it counts its tries. */
function moveFailing(...errors: unknown[]) {
	const move = async (): Promise<string> => {
		move.tries += 1;
		const error = errors.shift();
		if (error !== undefined) throw error;
		return "moved";
	};
	move.tries = 0;
	return move;
}

function errno(code: string): Error {
	return Object.assign(new Error(`${code}: operation refused`), { code });
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	assert.fail("expected a failure");
}

describe("moving a file Windows holds for another program", () => {
	test("tries again after 0.1, 0.2, 0.5, 1, 2 and 3 seconds, then says which file, why, and the fix", async () => {
		const held = errno("EBUSY");
		const move = moveFailing(...Array.from({ length: 10 }, () => held));

		const error = await failure(retryWhileWindowsHoldsNewFile(FROM, TO, move));

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "io");
		assert.equal(error.retryable, true);
		assert.equal(
			error.message,
			`Windows didn't let Atomic move the new file "${FROM}" to "${TO}" (EBUSY): another program, usually an antivirus scan, kept it open for more than 7 seconds. Run the command again. If it keeps happening, exclude "${dirname(TO)}" from real-time scanning.`,
		);
		assert.equal(error.cause, held);
		assert.deepEqual(waits.delays, [100, 200, 500, 1000, 2000, 3000]);
		assert.equal(move.tries, 7);
	});

	for (const code of ["EPERM", "EBUSY", "EACCES"]) {
		test(`counts ${code} as the file being held, and moves it once it is let go`, async () => {
			const move = moveFailing(errno(code));

			assert.equal(await retryWhileWindowsHoldsNewFile(FROM, TO, move), "moved");
			assert.equal(move.tries, 2);
		});
	}

	for (const [os, code] of [
		["5", "EPERM"],
		["32", "EBUSY"],
		["33", "EBUSY"],
	] as const) {
		test(`reads Windows error ${os} from a native error's text as ${code}`, async () => {
			const native = new Error(`Failed to copy the image: The process cannot access the file (os error ${os})`);

			const error = await failure(retryWhileWindowsHoldsNewFile(FROM, TO, moveFailing(...Array(7).fill(native))));

			assert.ok(isSnapshotError(error), String(error));
			assert.ok(error.message.includes(`(${code}): another program`), error.message);
		});
	}

	test("finds the held file's code up to three causes deep, and no deeper", async () => {
		const wrapped = (depth: number): Error => {
			let error: Error = errno("EBUSY");
			for (let i = 0; i < depth; i += 1) error = new Error(`step ${i}`, { cause: error });
			return error;
		};
		assert.equal(await retryWhileWindowsHoldsNewFile(FROM, TO, moveFailing(wrapped(3))), "moved");

		const tooDeep = wrapped(4);
		assert.equal(await failure(retryWhileWindowsHoldsNewFile(FROM, TO, moveFailing(tooDeep))), tooDeep);
	});

	for (const [what, error] of [
		["another error", errno("ENOENT")],
		["another Windows error in a native error's text", new Error("Failed to copy the image (os error 2)")],
		["an error without a cause", new Error("refused")],
		["an error whose cause is null", new Error("refused", { cause: null })],
	] as const) {
		test(`passes ${what} on at once`, async () => {
			const move = moveFailing(error);

			assert.equal(await failure(retryWhileWindowsHoldsNewFile(FROM, TO, move)), error);
			assert.equal(move.tries, 1);
			assert.deepEqual(waits.delays, []);
		});
	}

	test("stops waiting as soon as it is stopped", async () => {
		const stop = new AbortController();
		stop.abort();
		const move = moveFailing(errno("EBUSY"), errno("EBUSY"));

		const error = await failure(retryWhileWindowsHoldsNewFile(FROM, TO, move, stop.signal));

		assert.equal((error as Error).name, "AbortError");
		assert.equal(move.tries, 1);
	});

	test("off Windows, passes a refused move on at once", async () => {
		onPlatform("linux");
		const refused = errno("EBUSY");
		const move = moveFailing(refused);

		assert.equal(await failure(retryWhileWindowsHoldsNewFile(FROM, TO, move)), refused);
		assert.equal(move.tries, 1);
	});
});
