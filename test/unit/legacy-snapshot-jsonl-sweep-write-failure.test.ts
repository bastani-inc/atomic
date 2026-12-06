import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { sweepLegacySessionInJsonl } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup-jsonl.js";
import {
	fileExistsSync,
	makeTempDirectory,
	readTextSync,
	removeTempDirectory,
	writeTextSync,
} from "../helpers/runtime.js";

const failure = vi.hoisted(() => ({
	next: undefined as { readonly method: "writeFile" | "sync"; readonly error: Error } | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			const armed = failure.next;
			if (armed === undefined || args[1] !== "wx") return handle;
			failure.next = undefined;
			return new Proxy(handle, {
				get(target, property) {
					if (property === armed.method) {
						return async () => {
							throw armed.error;
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
});

const T = "2026-11-01T00:00:00.000Z";
const directories: string[] = [];

afterEach(() => {
	failure.next = undefined;
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

describe("a JSONL rewrite that fails part way", () => {
	for (const method of ["writeFile", "sync"] as const) {
		test(`leaves the session file, its index and its directory as they were when ${method} fails`, async () => {
			const directory = makeTempDirectory("atomic-legacy-jsonl-fail-");
			directories.push(directory);
			const path = join(directory, "session.jsonl");
			const content = `${[
				JSON.stringify({ type: "session", version: 4, id: "s1", createdAt: T, cwd: "/repo" }),
				JSON.stringify({ type: "worktree_snapshot", id: "w1", parentId: null, timestamp: T }),
				JSON.stringify({
					type: "message",
					id: "m2",
					parentId: "w1",
					timestamp: T,
					message: { role: "user", content: "hi" },
				}),
			].join("\n")}\n`;
			writeTextSync(path, content);
			writeTextSync(`${path}.idx`, "index");
			const error = new Error("no space left on device");
			failure.next = { method, error };

			await assert.rejects(
				sweepLegacySessionInJsonl(path, {
					withExclusiveAdvisoryLock: async (fn) => ({ acquired: true, value: await fn() }),
				}),
				error,
			);

			assert.equal(readTextSync(path, "utf8"), content);
			assert.equal(fileExistsSync(`${path}.idx`), true);
			assert.deepEqual(readdirSync(directory).sort(), ["session.jsonl", "session.jsonl.idx"]);
		});
	}
});
