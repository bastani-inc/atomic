import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, vi } from "vitest";
import { spawnContainedProcess } from "../src/utils/host-spawn.ts";

// A native module from before the start on its pool: it starts contained processes only on the JavaScript thread.
vi.mock("../src/utils/module-require.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/utils/module-require.js")>();
	return {
		...actual,
		createModuleRequire(moduleUrl: string): NodeJS.Require {
			const require = actual.createModuleRequire(moduleUrl);
			return Object.assign((id: string) => {
				const loaded = require(id);
				return id === "@bastani/atomic-natives" ? { ...loaded, startHostProcessAsync: undefined } : loaded;
			}, require);
		},
	};
});

const writeMarker = "require('node:fs').writeFileSync(process.argv[1], 'ran')";

test.runIf(process.platform === "win32")(
	"with a native module that starts processes only on this thread, a cancelled start never runs the program",
	async () => {
		const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-contained-sync-")));
		try {
			const started = join(directory, "started");
			const child = await spawnContainedProcess(process.execPath, ["-e", writeMarker, started]);
			assert.ok(child, "the native module's start on this thread did not start a contained process");
			await new Promise((resolve) => child.once("close", resolve));
			assert.equal(existsSync(started), true, "the uncancelled program did not run");

			const cancelled = join(directory, "cancelled");
			const cancel = new AbortController();
			const reason = new Error("cancelled before the start");
			cancel.abort(reason);
			const outcome = await spawnContainedProcess(process.execPath, ["-e", writeMarker, cancelled], {
				signal: cancel.signal,
			}).then(
				() => "started",
				(error: unknown) => error,
			);
			assert.equal(outcome, reason);
			await sleep(500);
			assert.equal(existsSync(cancelled), false, "the cancelled program ran");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
