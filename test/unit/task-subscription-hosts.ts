import assert from "node:assert/strict";
import type * as C from "../../packages/coding-agent/src/core/tasks/contracts.js";
import { sleep } from "../helpers/runtime.js";

export function value<T, E>(result: C.Result<T, E>): T {
	assert.equal(result.ok, true, result.ok ? undefined : JSON.stringify(result.error));
	if (!result.ok) throw new Error("refused");
	return result.value;
}

export async function until(check: () => boolean, ms = 20_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await sleep(10);
	assert.ok(check(), "timed out");
}
