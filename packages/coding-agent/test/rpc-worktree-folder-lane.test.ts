import { describe, expect, it } from "vitest";
import { createRpcInputScheduler } from "../src/modes/rpc/rpc-input-scheduler.ts";

/** A scheduler whose handler holds every line until the test releases it, recording the order lines start in. */
function heldScheduler() {
	const started: string[] = [];
	const releases = new Map<string, () => void>();
	const dispatch = createRpcInputScheduler((line) => {
		const { type } = JSON.parse(line) as { type: string };
		started.push(type);
		const { promise, resolve } = Promise.withResolvers<void>();
		releases.set(type, resolve);
		return promise;
	});
	return {
		started,
		send: (type: string) => dispatch(JSON.stringify({ id: type, type })),
		release: (type: string) => releases.get(type)?.(),
		isIdle: () => dispatch.isIdle(),
	};
}

describe("the engine's worktree-folder commands while a prompt is still running", () => {
	it("start at once instead of waiting behind it, since the terminal UI's last save waits on them", async () => {
		for (const command of ["leave_worktree_folder", "return_to_worktree_folder"]) {
			const scheduler = heldScheduler();
			scheduler.send("prompt");
			scheduler.send(command);
			scheduler.send("get_state");

			expect(scheduler.started, command).toEqual(["prompt", command]);

			scheduler.release(command);
			scheduler.release("prompt");
			await expect.poll(() => scheduler.started).toEqual(["prompt", command, "get_state"]);
			scheduler.release("get_state");
			await expect.poll(() => scheduler.isIdle()).toBe(true);
		}
	});
});
