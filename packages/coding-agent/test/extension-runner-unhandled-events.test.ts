import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionFactory } from "../src/index.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const harnesses: Harness[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
});

/** How many extension contexts one `message_update` builds, with `factories` loaded. */
async function contextsForOneUpdate(factories: ExtensionFactory[]): Promise<number> {
	const harness = await createHarness({ extensionFactories: factories });
	harnesses.push(harness);
	const runner = harness.session.extensionRunner;
	const contexts = vi.spyOn(runner, "createContext");
	await runner.emit(
		{
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x", partial: {} as never },
		},
		undefined,
		true,
	);
	return contexts.mock.calls.length;
}

test("a streamed message update that no extension listens to runs no extension dispatch", async () => {
	const unheard = await contextsForOneUpdate([
		(atomic) => {
			atomic.on("turn_start", () => {});
		},
	]);
	const updates: string[] = [];
	const heard = await contextsForOneUpdate([
		(atomic) => {
			atomic.on("message_update", (event) => {
				updates.push(event.assistantMessageEvent.type);
			});
		},
	]);

	expect(unheard).toBe(0);
	expect(heard).toBe(1);
	expect(updates).toEqual(["text_delta"]);
});
