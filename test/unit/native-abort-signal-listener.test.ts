/**
 * A native grep or glob given a caller's AbortSignal listens to it alongside the caller: the signal's own `onabort`
 * handler and its other listeners keep working, a signal that is already aborted cancels the call, and the call takes
 * its listener off the signal once it is over.
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { glob, grep } from "@bastani/atomic-natives";
import { afterAll, test } from "vitest";

const root = mkdtempSync(join(tmpdir(), "atomic-native-abort-"));
mkdirSync(join(root, "src"));
for (let index = 0; index < 400; index++) writeFileSync(join(root, "src", `file-${index}.txt`), "needle\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const calls = {
	grep: (signal: AbortSignal) => grep({ pattern: "needle", path: root, cache: false, signal }),
	glob: (signal: AbortSignal) => glob({ pattern: "**/*.txt", path: root, cache: false, signal }),
};

for (const [name, call] of Object.entries(calls)) {
	test(`a native ${name} keeps the caller's onabort handler on the signal it is given, and it still runs`, async () => {
		const controller = new AbortController();
		let handled = 0;
		const handler = () => {
			handled++;
		};
		controller.signal.onabort = handler;
		const pending = call(controller.signal).catch((error: unknown) => error);
		assert.equal(controller.signal.onabort, handler, "the call did not replace the caller's handler");
		controller.abort();
		await pending;
		assert.equal(handled, 1, "the caller's handler ran once");
	});

	test(`a native ${name} given a signal that is already aborted is cancelled`, async () => {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(call(controller.signal), /Operation aborted/);
	});

	test(`a native ${name} leaves no listener on a signal the caller reuses, once each call is over`, async () => {
		const controller = new AbortController();
		const own = () => {};
		controller.signal.addEventListener("abort", own);
		for (let index = 0; index < 5; index++) await call(controller.signal);
		assert.deepEqual(getEventListeners(controller.signal, "abort"), [own]);
	});
}
