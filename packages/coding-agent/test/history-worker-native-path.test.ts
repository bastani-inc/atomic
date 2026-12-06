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

	it("match on the engine thread when no worker can load the native engine, and say once which path the workers tried", async () => {
		const executable = join(root, process.platform === "win32" ? "atomic.exe" : "atomic");
		writeFileSync(executable, "");
		Object.defineProperty(process, "execPath", { value: executable, configurable: true, writable: false });
		runtime.compiled = true;
		const { clearDeprecationWarningsForTests, setDeprecationWarningSink } = await import(
			"../src/utils/deprecation.js"
		);
		const { openNodeSqliteDatabase } = await import("../src/core/storage/node-sqlite.js");
		const { SqlSessionStore } = await import("../src/core/storage/session/sql-session-store.js");
		const { SESSION_FORMAT_VERSION } = await import("../src/core/storage/session/types.js");
		const { createHistoryRouter } = await import("../src/core/tools/history-protocol.js");
		clearDeprecationWarningsForTests();
		const warnings: string[] = [];
		const stopWarnings = setDeprecationWarningSink((message) => warnings.push(message));
		const raw = await openNodeSqliteDatabase(join(root, "sessions.sqlite"));
		const store = await SqlSessionStore.open(raw);
		try {
			const cwd = join(root, "project");
			const at = Date.parse("2026-11-01T00:00:00.000Z");
			await store.create(
				{ id: "s", version: SESSION_FORMAT_VERSION, createdAt: new Date(at).toISOString(), cwd },
				["first line", "zephyr-meadow7 here", "last line"].map((text, index) => ({
					type: "message" as const,
					id: `e${index + 1}`,
					parentId: index === 0 ? null : `e${index}`,
					timestamp: new Date(at + index * 1000).toISOString(),
					message: { role: "user" as const, content: text, timestamp: at + index * 1000 },
				})),
			);
			const router = createHistoryRouter({ cwd, sessionStore: () => store, budget: { timeMs: 60_000 } });
			for (let search = 0; search < 2; search++) {
				const text = await router.search!("history://sessions/s", {
					pattern: "zephyr-me\\w+",
					ignoreCase: false,
					literal: false,
					contextBefore: 0,
					contextAfter: 0,
				});
				assert.match(text ?? "", /^history:\/\/sessions\/s:2: zephyr-meadow7 here$/m);
			}
			assert.equal(warnings.length, 1, JSON.stringify(warnings));
			assert.match(warnings[0]!, /engine's own thread/);
			assert.ok(
				warnings[0]!.includes(join(root, "node_modules", "@bastani", "atomic-natives")),
				`the warning names the path the workers tried: ${warnings[0]}`,
			);
		} finally {
			stopWarnings();
			clearDeprecationWarningsForTests();
			await store.close();
			await raw.close();
		}
	});
});
