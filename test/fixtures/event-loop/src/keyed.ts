import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";

interface FileIo {
	stat(path: string): unknown;
	read(path: string): string;
}

const fileIo: FileIo = {
	stat: (path) => statSync(path),
	read: (path) => readFileSync(path, "utf8"),
};

type FileOp = keyof FileIo;

/** Dispatches through a key whose type is a union of string literals: every member it can name can run. */
export function runFileOp(op: FileOp, path: string): unknown {
	const operation = fileIo[op] as (path: string) => unknown;
	return operation(path);
}

type AsyncFileIo = { readonly [Op in FileOp]: (path: string) => Promise<unknown> };

const asyncFileIo: AsyncFileIo = {
	stat: async (path) => lstatSync(path),
	read: async (path) => realpathSync(path),
};

/** A mapped type declares no members of its own: the object literal that implements it does. */
export function runAsyncFileOp(op: FileOp, path: string): Promise<unknown> {
	const operation = asyncFileIo[op];
	return operation(path);
}

const listings = {
	list: (path: string) => readdirSync(path),
};

/** A key typed `string` names no member the type can check, so nothing is followed through it. */
export function runListingByName(name: string, path: string): unknown {
	const operation = (listings as unknown as Record<string, (path: string) => unknown>)[name];
	return operation?.(path);
}
