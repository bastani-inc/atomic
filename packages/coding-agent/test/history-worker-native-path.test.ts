import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ compiled: false }));

// In a built binary, once the extension host-module bridge registers the native package as a Bun runtime module,
// `require.resolve` answers with the package's bare name.
vi.mock("../src/utils/module-require.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/utils/module-require.js")>();
	return {
		...actual,
		createModuleRequire(moduleUrl: string): NodeJS.Require {
			const require = actual.createModuleRequire(moduleUrl);
			if (!runtime.compiled) return require;
			return Object.assign((id: string) => require(id), require, {
				resolve: Object.assign((id: string) => id, { paths: require.resolve.paths }),
			});
		},
	};
});

const execPathDescriptor = Object.getOwnPropertyDescriptor(process, "execPath")!;
let root: string;

beforeEach(() => {
	vi.resetModules();
	root = mkdtempSync(join(tmpdir(), "history-native-path-"));
});

afterEach(() => {
	runtime.compiled = false;
	Object.defineProperty(process, "execPath", execPathDescriptor);
	rmSync(root, { recursive: true, force: true });
});

/** An executable in a folder that ships the native engine's package in `node_modules`, as a built binary does. */
function binaryFolder(): string {
	const packageDir = dirname(dirname(createRequire(import.meta.url).resolve("@bastani/atomic-natives")));
	const scope = join(root, "node_modules", "@bastani");
	mkdirSync(scope, { recursive: true });
	symlinkSync(packageDir, join(scope, "atomic-natives"), "junction");
	const executable = join(root, process.platform === "win32" ? "atomic.exe" : "atomic");
	writeFileSync(executable, "");
	return executable;
}

function entry(text: string): Uint8Array {
	return new TextEncoder().encode(
		JSON.stringify({
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-11-01T00:00:00.000Z",
			message: { role: "user", content: text, timestamp: 0 },
		}),
	);
}

describe("history pattern workers in a built binary", () => {
	it("load the native engine shipped next to the executable, and match a regex batch there", async () => {
		const executable = binaryFolder();
		Object.defineProperty(process, "execPath", { value: executable, configurable: true, writable: false });
		runtime.compiled = true;
		const { nativeSearchBindingPath } = await import("../src/core/tools/search-native.js");
		const { matchEntriesInWorker } = await import("../src/core/tools/history-regex-worker.js");
		const pattern = "zephyr-me\\w+";
		const outcome = await matchEntriesInWorker(
			[{ seq: 1, chunks: [entry("first line\nzephyr-meadow7 here\nlast line")] }],
			[],
			{
				pattern,
				flags: "",
				ignoreCase: false,
				literal: false,
				engine: "both",
				nativePath: nativeSearchBindingPath(),
				nativeOptions: { pattern, ignoreCase: false, multiline: false, contextBefore: 0, contextAfter: 0 },
			},
			64 * 1024,
			"all",
			false,
			20_000,
		);
		assert.ok("matched" in outcome, `the worker answered ${JSON.stringify(outcome)}`);
		assert.deepEqual(
			outcome.matched.found.flatMap(({ matched, lines }) => matched.map((line) => lines?.[line])),
			["zephyr-meadow7 here"],
		);
	});
});
