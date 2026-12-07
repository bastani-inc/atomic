/** Which prompt a message an input hook sends belongs to. */
import assert from "node:assert/strict";
import { test } from "vitest";
import { runInputHookCallback, runInputHooksOf, runningInputHookOrigin } from "../src/core/user-message-origin.ts";

test("an input hook's sends belong to its prompt only while its callback runs, and not to a prompt it sends itself", async () => {
	const released = Promise.withResolvers<void>();
	let afterItsCallback: Promise<string | undefined> | undefined;
	let inAMicrotask: string | undefined = "not read";
	const seen = await runInputHooksOf("the prompt", async () => {
		// The first hook returns at once and leaves work behind: a microtask, and a send once the next hook releases it.
		await runInputHookCallback(() => {
			queueMicrotask(() => {
				inAMicrotask = runningInputHookOrigin();
			});
			afterItsCallback = released.promise.then(() => runningInputHookOrigin());
		});
		return runInputHookCallback(async () => {
			const own = runningInputHookOrigin();
			released.resolve();
			const first = await afterItsCallback;
			// The hook sends a prompt without an origin, whose own hooks run inside it.
			const nested = await runInputHooksOf(undefined, async () =>
				runInputHookCallback(() => runningInputHookOrigin()),
			);
			return { own, first, nested };
		});
	});

	assert.deepEqual(seen, { own: "the prompt", first: undefined, nested: undefined });
	assert.equal(inAMicrotask, undefined, "a microtask the first hook queued runs after it returned");
	assert.equal(
		await runInputHooksOf("the prompt", async () => runningInputHookOrigin()),
		undefined,
		"outside any hook callback",
	);
	assert.equal(runningInputHookOrigin(), undefined);
});

test("a hook callback whose result fails as it is read closes its origin too", async () => {
	const released = Promise.withResolvers<void>();
	let afterwards: Promise<string | undefined> | undefined;
	await runInputHooksOf("the prompt", async () => {
		assert.throws(
			() =>
				runInputHookCallback((): unknown => {
					afterwards = released.promise.then(() => runningInputHookOrigin());
					// A result whose `then` can't be read: checking whether it is a promise throws.
					return new Proxy(
						{},
						{
							get(): never {
								throw new Error("the result's then failed");
							},
						},
					);
				}),
			/the result's then failed/,
		);
	});
	released.resolve();
	assert.equal(await afterwards, undefined);
});

test("an async hook callback's sends count until its settlement is observed, also from a microtask it queued before returning", async () => {
	const released = Promise.withResolvers<void>();
	let inAMicrotask: string | undefined;
	let afterwards: Promise<string | undefined> | undefined;
	await runInputHooksOf("the prompt", async () =>
		runInputHookCallback(async () => {
			queueMicrotask(() => {
				inAMicrotask = runningInputHookOrigin();
			});
			afterwards = released.promise.then(() => runningInputHookOrigin());
		}),
	);
	released.resolve();
	assert.equal(inAMicrotask, "the prompt", "a send started before the settlement was observed is the callback's");
	assert.equal(await afterwards, undefined, "a send started after it is not");
});

test("an async hook callback whose promise fails as it is awaited closes its origin too", async () => {
	const released = Promise.withResolvers<void>();
	let afterwards: Promise<string | undefined> | undefined;
	await runInputHooksOf("the prompt", async () => {
		await assert.rejects(
			async () =>
				runInputHookCallback(() => {
					afterwards = released.promise.then(() => runningInputHookOrigin());
					// A promise whose constructor can't be read: waiting for it fails.
					const result = Promise.resolve();
					Object.defineProperty(result, "constructor", {
						get(): never {
							throw new Error("the promise's constructor failed");
						},
					});
					return result;
				}),
			/the promise's constructor failed/,
		);
	});
	released.resolve();
	assert.equal(await afterwards, undefined);
});
