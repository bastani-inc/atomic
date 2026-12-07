import { existsSync, readdirSync, statSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import { useTemporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import type { CustomEntry } from "../src/core/session-manager-types.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { releasedHistoryFiles } from "../src/core/storage/session/released-history-files.js";

export const open = vi.mocked(fsPromises.open);

export const readFile = vi.mocked(fsPromises.readFile);

export const rm = vi.mocked(fsPromises.rm);

export const mkdir = vi.mocked(fsPromises.mkdir);

export const rename = vi.mocked(fsPromises.rename);

export const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

/** Holds the next file `open` until the returned function runs, then fails it with `failure` or opens it. */
export function holdNextOpen(failure?: Error): () => void {
	let resume!: () => void;
	const held = new Promise<void>((resolve) => {
		resume = resolve;
	});
	open.mockImplementationOnce(async (...args: Parameters<typeof actual.open>) => {
		await held;
		if (failure !== undefined) throw failure;
		return actual.open(...args);
	});
	return resume;
}

/**
 * How the in-memory store keeps a released session's history out of process memory (#4502): `release()` moves the
 * entries it holds to the session's file under the agent directory, a load reads that file once and adds what was
 * appended since, and an append writes nothing to disk. Operations are counted, not timed.
 */
export const agentDir = useTemporaryAgentDir();

export const files = releasedHistoryFiles(agentDir);

export const opened: MemorySessionStore[] = [];

export function newStore(): MemorySessionStore {
	const store = new MemorySessionStore(undefined, files);
	opened.push(store);
	return store;
}

export const header = (id: string, cwd = "/repo") => ({
	id,
	version: 4 as const,
	createdAt: "2026-11-06T00:00:00.000Z",
	cwd,
});

export function entry(id: string, text = `note ${id} ${"x".repeat(200)} → done`): CustomEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-11-06T00:00:00.000Z",
		customType: "note",
		data: { text },
	};
}

export const entries = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, index) => entry(`${prefix}-${index}`));

/** The UTF-8 bytes the store keeps for these entries: their JSON, comma-separated, without brackets. */
export const entryBytes = (list: readonly CustomEntry[]) => Buffer.byteLength(JSON.stringify(list)) - 2;

/** Where released history is kept under an agent directory, spelled out so the tests pin it. */
export const releasedHistoryUnder = (root: string) => join(root, "released-history");

/** The process directories under `root`'s released-history directory: `<host>/<pid>-<start>`, for every host. */
export function processDirectories(root = agentDir): string[] {
	const released = releasedHistoryUnder(root);
	if (!existsSync(released)) return [];
	return readdirSync(released).flatMap((host) =>
		readdirSync(join(released, host)).map((name) => join(released, host, name)),
	);
}

/** The stores' directories in this process's directory under the agent directory, and the files in each. */
export function spillDirectories(): Array<{ path: string; files: string[] }> {
	return processDirectories()
		.filter((directory) => directory.split(/[\\/]/).at(-1)?.startsWith(`${process.pid}-`))
		.flatMap((directory) =>
			readdirSync(directory).map((name) => ({
				path: join(directory, name),
				files: readdirSync(join(directory, name)),
			})),
		);
}

export function spillFileSizes(): number[] {
	return spillDirectories().flatMap(({ path, files }) => files.map((file) => statSync(join(path, file)).size));
}

export async function created(store: MemorySessionStore, id: string, list: readonly CustomEntry[]) {
	await store.create(header(id), []);
	await store.append(id, list, { expectSeq: 0 });
}
