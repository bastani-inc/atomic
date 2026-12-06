import type { ModelsRefreshOptions, ModelsRefreshResult } from "@bastani/atomic-ai";
import { describe, expect, it } from "vitest";
import { refreshRetryingSuperseded, SUPERSEDED_REFRESH_SETTLE_WAIT_MS } from "../src/core/model-refresh-retry.ts";

const superseded = Object.assign(new Error("The model list of listed wasn't read."), { code: "superseded" });

function runtimeReplacedOnce(whenRegistrationRefreshesSettled: () => Promise<void>) {
	const calls: Array<readonly string[] | undefined> = [];
	return {
		calls,
		runtime: {
			refresh: async (options?: ModelsRefreshOptions): Promise<ModelsRefreshResult> => {
				calls.push(options?.providers);
				return { aborted: false, errors: calls.length === 1 ? new Map([["listed", superseded]]) : new Map() };
			},
			whenRegistrationRefreshesSettled,
		},
	};
}

describe("refreshRetryingSuperseded", () => {
	it("stops waiting for registrations as soon as its caller aborts, without waiting for them to settle", async () => {
		let markWaiting!: () => void;
		const waiting = new Promise<void>((resolve) => {
			markWaiting = resolve;
		});
		const { calls, runtime } = runtimeReplacedOnce(() => {
			markWaiting();
			return new Promise<void>(() => {});
		});
		const controller = new AbortController();

		const refreshed = refreshRetryingSuperseded(runtime, { signal: controller.signal });
		await waiting;
		controller.abort();

		await expect(refreshed).resolves.toEqual({ aborted: true, errors: new Map([["listed", superseded]]) });
		expect(calls).toEqual([undefined]);
	});

	it("reads the replaced provider again after the settle bound when registrations never settle", async () => {
		const { calls, runtime } = runtimeReplacedOnce(() => new Promise<void>(() => {}));
		const started = performance.now();

		const result = await refreshRetryingSuperseded(runtime);

		expect(result).toEqual({ aborted: false, errors: new Map() });
		expect(calls).toEqual([undefined, ["listed"]]);
		expect(performance.now() - started).toBeGreaterThanOrEqual(SUPERSEDED_REFRESH_SETTLE_WAIT_MS - 50);
	});
});
