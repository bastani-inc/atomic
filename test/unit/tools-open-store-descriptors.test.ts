import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { createReadToolDefinition } from "../../packages/coding-agent/src/core/tools/read.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

/** How the process's descriptors answer: as the system does, or with a failure on listing them or on reading each one. */
const descriptors = vi.hoisted(() => ({ fail: "none" as "none" | "list" | "entry" }));
const FOLDER = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readdir = ((path: unknown, ...rest: unknown[]) =>
		descriptors.fail === "list" && path === FOLDER
			? Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }))
			: (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest)) as typeof actual.readdir;
	return { ...actual, readdir, default: { ...actual, readdir } };
});

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const fstat = ((fd: number, ...rest: unknown[]) => {
		const callback = rest.at(-1) as (error: NodeJS.ErrnoException | null) => void;
		if (descriptors.fail === "entry")
			queueMicrotask(() => callback(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })));
		else (actual.fstat as (...args: unknown[]) => void)(fd, ...rest);
	}) as typeof actual.fstat;
	return { ...actual, fstat, default: { ...actual, fstat } };
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	descriptors.fail = "none";
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A folder holding a text file this process doesn't hold open, beside a store it has open. */
async function folderBesideOpenStore(): Promise<string> {
	const root = makeTempDirectory("atomic-open-store-descriptors-");
	cleanups.push(() => removeTempDirectory(root));
	mkdirSync(join(root, "store"));
	const database = await openNodeSqliteDatabase(join(root, "store", "store.sqlite"));
	cleanups.push(() => database.close());
	await database.exec("CREATE TABLE items (n INTEGER NOT NULL)");
	writeFileSync(join(root, "notes.txt"), "a needle in the notes\n");
	return root;
}

const read = (dir: string) =>
	createReadToolDefinition(dir).execute("descriptors", { path: "notes.txt" }, undefined, undefined, {} as never);

for (const fail of ["list", "entry"] as const)
	test.runIf(process.platform !== "win32")(
		`while a store is open, a file is refused when ${fail === "list" ? "the process's descriptors can't be listed" : "one of its descriptors can't be read"} (#7493)`,
		async () => {
			const dir = await folderBesideOpenStore();
			await read(dir);
			descriptors.fail = fail;
			await assert.rejects(
				read(dir),
				/^Error: Atomic can't tell whether notes\.txt is open in this process while it has a SQLite database open, and reading it here could end the locks the process holds on it\./,
			);
		},
	);
