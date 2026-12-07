/**
 * A native grep or glob given a caller's AbortSignal listens to it alongside the caller: the signal's own `onabort`
 * handler and its other listeners keep working, a signal that is already aborted cancels the call, and the call takes
 * its listener off the signal once it is over.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { glob, grep } from "@bastani/atomic-natives";
import { afterAll, test } from "vitest";

const nativeEntry = createRequire(import.meta.url).resolve("@bastani/atomic-natives");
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

	test(`a native ${name} is cancelled even when a handler of the caller's stops the abort event's other listeners`, async () => {
		const controller = new AbortController();
		controller.signal.onabort = (event) => event.stopImmediatePropagation();
		const pending = call(controller.signal);
		// Aborted before the scan of 400 files can end.
		controller.abort();
		await assert.rejects(pending, /Operation aborted/);
	});

	test(`a native ${name} leaves no listener on a signal the caller reuses, once each call is over`, async () => {
		const controller = new AbortController();
		const own = () => {};
		controller.signal.addEventListener("abort", own);
		for (let index = 0; index < 5; index++) await call(controller.signal);
		assert.deepEqual(getEventListeners(controller.signal, "abort"), [own]);
	});

	test(`a native ${name} aborted before its result reaches the caller is cancelled, even when its work already ended`, async () => {
		const controller = new AbortController();
		const pending = call(controller.signal);
		// This thread waits while the scan of 400 small files ends on its own thread, past its last check of the signal.
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
		controller.abort();
		await assert.rejects(pending, /Operation aborted/);
	});
}

test("a signal-like object that is not an AbortSignal but dispatches abort still cancels a native grep", async () => {
	const target = new EventTarget();
	const pending = grep({ pattern: "needle", path: root, cache: false, signal: target as unknown as AbortSignal });
	target.dispatchEvent(new Event("abort"));
	await assert.rejects(pending, /Operation aborted/);
});

test("a native grep keeps no signal it cannot listen to alive, and a cleanup that throws stays out of the caller's way", () => {
	// In a process of its own, to collect garbage and to see uncaught errors.
	const script = `
		const { grep } = require(${JSON.stringify(nativeEntry)});
		const uncaught = [];
		process.on("uncaughtException", (error) => uncaught.push(String(error)));
		const collected = { plain: 0, control: 0 };
		const registry = new FinalizationRegistry((kind) => collected[kind]++);
		// Each call in a function of its own, so no suspended frame holds a signal after its call.
		const once = async () => {
			const plain = { aborted: false };
			registry.register(plain, "plain");
			registry.register({}, "control");
			await grep({ pattern: "needle", path: ${JSON.stringify(root)}, cache: false, signal: plain });
		};
		(async () => {
			for (let index = 0; index < 8; index++) await once();
			const throwing = new EventTarget();
			throwing.removeEventListener = () => { throw new Error("cleanup refused"); };
			const result = await grep({ pattern: "needle", path: ${JSON.stringify(root)}, cache: false, signal: throwing });
			for (let round = 0; round < 5; round++) {
				global.gc();
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			console.log(JSON.stringify({ collected, uncaught, matches: result.totalMatches }));
		})();
	`;
	const run = spawnSync(process.execPath, ["--expose-gc", "-e", script], { encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)!), {
		collected: { plain: 8, control: 8 },
		uncaught: [],
		matches: 400,
	});
});
