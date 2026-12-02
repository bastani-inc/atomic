import type * as Fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	canonicalPath,
	foldsCase,
	RealHomeAccessError,
	type RealHomeViolationCheck,
	realHomeDirectories,
	recordViolations,
} from "./real-home-storage-guard.js";

/** The owners index, and when Atomic last warned about a claim, both in the default agent directory. */
const PROTECTED = [join(".atomic", "agent", "storage-owners"), join(".atomic", "agent", "storage-notices")] as const;

const REMEDY =
	"Atomic records the agent directory that owns a parent directory's store, and when it last warned about a claim, under the home directory; a test whose agent directory becomes such an owner, or that stops the search for one, must point HOME and USERPROFILE at a temporary directory";

/** A test wrote to the owners index of the user's own Atomic installation under the real home directory. */
export class RealHomeOwnersIndexWriteError extends RealHomeAccessError {
	override readonly name = "RealHomeOwnersIndexWriteError" as const;
	readonly code = "real-home-owners-index-write" as const;
	readonly hint = REMEDY;

	constructor(
		readonly path: string,
		readonly protectedDirectory: string,
	) {
		super(`Test wrote to the real home directory's owners index: ${path} (real-home-owners-index-write). ${REMEDY}.`);
	}
}

export interface RealHomeOwnersIndexGuard extends RealHomeViolationCheck {
	readonly directories: readonly string[];
}

/** The owners index and notices Atomic would write under every home directory it could resolve for this process. */
export function realHomeOwnersIndexDirectories(env: NodeJS.ProcessEnv = process.env): string[] {
	return [...new Set(realHomeDirectories(env).flatMap((home) => PROTECTED.map((directory) => join(home, directory))))];
}

/** The protected directory a path is in or names, with symlinks and Windows short names resolved on both sides. */
export function protectedOwnersIndexOf(
	target: string | URL | Buffer,
	directories: readonly string[],
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const path = target instanceof URL ? fileURLToPath(target) : target.toString();
	const comparable = (value: string) => (foldsCase(platform) ? value.toLowerCase() : value);
	// Every other write pays one string comparison.
	if (!comparable(path).includes("storage-owners") && !comparable(path).includes("storage-notices")) return undefined;
	const canonical = comparable(canonicalPath(path));
	return directories.find((directory) => {
		const root = comparable(canonicalPath(directory));
		return canonical === root || canonical.startsWith(`${root}${sep}`);
	});
}

const GUARD = Symbol.for("atomic.test.realHomeOwnersIndexGuard");
type GuardState = RealHomeOwnersIndexGuard & { readonly directories: string[] };
type Guarded<F> = F & { readonly [GUARD]?: GuardState };
interface GuardedFs {
	writeFileSync: Guarded<typeof Fs.writeFileSync>;
	mkdirSync: typeof Fs.mkdirSync;
	renameSync: typeof Fs.renameSync;
	promises: {
		writeFile: (target: Fs.PathLike, ...rest: unknown[]) => Promise<unknown>;
		mkdir: (target: Fs.PathLike, ...rest: unknown[]) => Promise<unknown>;
		rename: (from: Fs.PathLike, to: Fs.PathLike) => Promise<unknown>;
	};
}

/**
 * Refuse every file written, directory made or file renamed into `directories` in this process, before it happens:
 * `writeFileSync`, `mkdirSync` and `renameSync` and their `fs.promises` forms, the ways Atomic writes the owners index.
 * The functions are replaced on the real module, as the settings guard replaces `readFileSync`. A refusal is thrown (or
 * rejected) and also kept for `assertNoViolations`, so a lookup that ignores a failed write, as Atomic's does, cannot
 * hide it. Installing again adds `directories` to the guard already in place.
 */
export function installRealHomeOwnersIndexGuard(directories: readonly string[]): RealHomeOwnersIndexGuard {
	const fs = createRequire(import.meta.url)("node:fs") as GuardedFs;
	const guard = fs.writeFileSync[GUARD] ?? guardWrites(fs);
	for (const directory of directories) if (!guard.directories.includes(directory)) guard.directories.push(directory);
	return guard;
}

function guardWrites(fs: GuardedFs): GuardState {
	const violations = recordViolations<RealHomeOwnersIndexWriteError>("real-home owners index writes");
	const guard: GuardState = { directories: [], assertNoViolations: violations.assertNoViolations };
	const refusal = (target: Fs.PathLike): RealHomeOwnersIndexWriteError | undefined => {
		if (typeof target !== "string" && !(target instanceof URL) && !Buffer.isBuffer(target)) return undefined;
		const directory = protectedOwnersIndexOf(target, guard.directories);
		return directory === undefined
			? undefined
			: violations.record(new RealHomeOwnersIndexWriteError(target.toString(), directory));
	};
	const { writeFileSync, mkdirSync, renameSync } = fs;
	const { writeFile, mkdir, rename } = fs.promises;
	fs.writeFileSync = Object.assign(
		function guardedWriteFileSync(this: unknown, ...args: Parameters<typeof Fs.writeFileSync>) {
			const error = refusal(args[0] as Fs.PathLike);
			if (error !== undefined) throw error;
			return Reflect.apply(writeFileSync, this, args);
		},
		{ [GUARD]: guard },
	);
	fs.mkdirSync = function guardedMkdirSync(this: unknown, ...args: Parameters<typeof Fs.mkdirSync>) {
		const error = refusal(args[0]);
		if (error !== undefined) throw error;
		return Reflect.apply(mkdirSync, this, args);
	} as typeof Fs.mkdirSync;
	fs.renameSync = function guardedRenameSync(this: unknown, from: Fs.PathLike, to: Fs.PathLike) {
		const error = refusal(to);
		if (error !== undefined) throw error;
		return Reflect.apply(renameSync, this, [from, to]);
	};
	fs.promises.writeFile = async function guardedWriteFile(this: unknown, target: Fs.PathLike, ...rest: unknown[]) {
		const error = refusal(target);
		if (error !== undefined) throw error;
		return Reflect.apply(writeFile, this, [target, ...rest]);
	};
	fs.promises.mkdir = async function guardedMkdir(this: unknown, target: Fs.PathLike, ...rest: unknown[]) {
		const error = refusal(target);
		if (error !== undefined) throw error;
		return Reflect.apply(mkdir, this, [target, ...rest]);
	};
	fs.promises.rename = async function guardedRename(this: unknown, from: Fs.PathLike, to: Fs.PathLike) {
		const error = refusal(to);
		if (error !== undefined) throw error;
		return Reflect.apply(rename, this, [from, to]);
	};
	syncBuiltinESMExports();
	return guard;
}
