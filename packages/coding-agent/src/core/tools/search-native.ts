import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import { createChildProcessEnvironment } from "../../utils/child-process.ts";
import { createModuleRequire } from "../../utils/module-require.js";

type NativeBinding = {
	glob: (options: NativeGlobOptions) => Promise<NativeGlobResult>;
	grep: (options: NativeGrepOptions) => Promise<NativeGrepResult>;
	search?: (content: string | Uint8Array, options: NativeTextSearchOptions) => NativeTextSearchResult;
	hasMatch?: (
		content: string | Uint8Array,
		pattern: string | Uint8Array,
		ignoreCase?: boolean | null,
		multiline?: boolean | null,
	) => boolean;
	invalidateFsScanCache?: (path?: string | null) => void;
};

export type NativeGlobMatch = {
	path: string;
	fileType: "File" | "Dir" | "Symlink" | number;
	mtime?: number;
	size?: number;
};

export type NativeGlobOptions = {
	pattern: string;
	path: string;
	fileType?: "File" | "Dir" | "Symlink" | number;
	recursive?: boolean;
	hidden?: boolean;
	maxResults?: number;
	gitignore?: boolean;
	cache?: boolean;
	sortByMtime?: boolean;
	includeNodeModules?: boolean;
	signal?: AbortSignal;
	timeoutMs?: number;
};

export type NativeGlobResult = {
	matches: NativeGlobMatch[];
	totalMatches: number;
};

export type NativeGrepMatch = {
	path: string;
	lineNumber: number;
	line: string;
	contextBefore?: Array<{ lineNumber: number; line: string }>;
	contextAfter?: Array<{ lineNumber: number; line: string }>;
	truncated?: boolean;
	matchCount?: number;
};

export type NativeGrepOptions = {
	pattern: string;
	path: string;
	cwd?: string;
	glob?: string;
	type?: string;
	ignoreCase?: boolean;
	multiline?: boolean;
	hidden?: boolean;
	gitignore?: boolean;
	cache?: boolean;
	maxCount?: number;
	offset?: number;
	contextBefore?: number;
	contextAfter?: number;
	context?: number;
	maxColumns?: number;
	mode?: "content" | "count" | "filesWithMatches";
	maxCountPerFile?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
};

export type NativeGrepResult = {
	matches: NativeGrepMatch[];
	totalMatches: number;
	filesWithMatches: number;
	filesSearched: number;
	limitReached: boolean;
	skippedOversized?: number;
	error?: string;
};
export type NativeTextSearchOptions = Omit<
	NativeGrepOptions,
	"path" | "cwd" | "glob" | "type" | "hidden" | "gitignore" | "cache" | "maxCountPerFile" | "signal" | "timeoutMs"
>;
export type NativeTextSearchResult = {
	matches: Array<Omit<NativeGrepMatch, "path">>;
	matchCount: number;
	limitReached: boolean;
	error?: string;
};

let cachedLoadResult: NativeBinding | null | false = null;

export function resetNativeSearchBindingCache(): void {
	cachedLoadResult = null;
}

export function loadNativeSearchBinding(): NativeBinding | null {
	if (cachedLoadResult !== null) return cachedLoadResult || null;
	try {
		const require = createModuleRequire(import.meta.url);
		const binding = require("@bastani/atomic-natives") as Partial<NativeBinding>;
		if (typeof binding.glob !== "function" || typeof binding.grep !== "function") {
			cachedLoadResult = false;
			return null;
		}
		cachedLoadResult = binding as NativeBinding;
		return cachedLoadResult;
	} catch {
		cachedLoadResult = false;
		return null;
	}
}

let cachedBindingPath: string | false | null = null;

/**
 * The absolute path a worker thread loads to run the same native search engine; `undefined` where it cannot be found.
 * In a built binary, once the extension host-module bridge registers the package as a runtime module, resolving it
 * answers with its bare name, which a worker cannot load (#7111). There the package is the one in the `node_modules`
 * shipped next to the executable, which is where this thread loads it from.
 */
export function nativeSearchBindingPath(): string | undefined {
	if (cachedBindingPath === null) {
		try {
			const resolved = createModuleRequire(import.meta.url).resolve("@bastani/atomic-natives");
			cachedBindingPath = isAbsolute(resolved)
				? resolved
				: join(dirname(process.execPath), "node_modules", "@bastani", "atomic-natives");
		} catch {
			cachedBindingPath = false;
		}
	}
	return cachedBindingPath || undefined;
}

/**
 * The script a native search's child process runs: it reads one request (the engine's path, `grep` or `glob`, and its
 * options) from stdin, runs it on the engine it loads, and writes `{ result }` or `{ error }` as JSON.
 */
const NATIVE_SEARCH_CHILD_SOURCE = `let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
	const { binding, operation, options } = JSON.parse(input);
	Promise.resolve()
		.then(() => require(binding)[operation](options))
		.then(
			(result) => process.stdout.write(JSON.stringify({ result })),
			(error) => process.stdout.write(JSON.stringify({ error: String(error && error.message ? error.message : error) })),
		);
});`;

function runNativeSearchInChildProcess<Options extends { signal?: AbortSignal; cache?: boolean }, Result>(
	binding: string,
	operation: "grep" | "glob",
	{ signal, ...options }: Options,
): Promise<Result> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		// A compiled Atomic runs the script as the Bun runtime it carries; Node and Bun ignore the variable otherwise.
		const child = spawn(process.execPath, ["-e", NATIVE_SEARCH_CHILD_SOURCE], {
			env: createChildProcessEnvironment({ BUN_BE_BUN: "1" }),
			stdio: ["pipe", "pipe", "pipe"],
		});
		const stdout: Buffer[] = [];
		let stderr = "";
		const stop = () => child.kill();
		signal?.addEventListener("abort", stop, { once: true });
		// A child that exits before it reads the request breaks this pipe; its exit, reported on close, says why.
		child.stdin.on("error", () => {});
		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			signal?.removeEventListener("abort", stop);
			reject(error);
		});
		child.on("close", (code) => {
			signal?.removeEventListener("abort", stop);
			if (signal?.aborted) {
				reject(signal.reason);
				return;
			}
			let answer: { result?: Result; error?: string };
			try {
				answer = JSON.parse(Buffer.concat(stdout).toString("utf8")) as { result?: Result; error?: string };
			} catch {
				reject(new Error(`The native search process exited with code ${code}: ${stderr.trim()}`));
				return;
			}
			if (answer.error !== undefined) reject(new Error(answer.error));
			else resolve(answer.result as Result);
		});
		child.stdin.end(JSON.stringify({ binding, operation, options: { ...options, cache: false } }));
	});
}

/**
 * The native search engine's `grep` and `glob`, run in a child process of this executable, for a search that must not
 * open files in this process; undefined where the engine can't be found. Each call starts one child, which loads the
 * engine, runs the search and exits; its scan cache lasts only that call.
 */
export function nativeSearchInChildProcess(): Pick<NativeBinding, "grep" | "glob"> | undefined {
	const binding = nativeSearchBindingPath();
	if (binding === undefined) return undefined;
	return {
		grep: (options) => runNativeSearchInChildProcess(binding, "grep", options),
		glob: (options) => runNativeSearchInChildProcess(binding, "glob", options),
	};
}

export function invalidateNativeSearchCache(path?: string): void {
	loadNativeSearchBinding()?.invalidateFsScanCache?.(path ?? null);
}
