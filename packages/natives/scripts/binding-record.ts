/**
 * The Rust flags a native binding is built with, and the record of each build beside the binding.
 *
 * A binding built with someone's own cargo configuration, such as `target-cpu=native` in `~/.cargo/config.toml`,
 * runs only on CPUs like theirs. So the build gives cargo exactly the flags this repository's `.cargo/config.toml`
 * sets for the target, through RUSTFLAGS, which takes precedence over every cargo configuration file, and writes
 * `<binding>.build.json` beside the binding: its digest, its target, those flags and a digest of the sources it was
 * built from. A release archive packs a binding only when that record shows it was built this way from the checkout's
 * sources (run this file with the bindings to check: `bun packages/natives/scripts/binding-record.ts FILE...`).
 */
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BINDING_SOURCES } from "./native-sources.mjs";

function errnoCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;
}

/** The repository's root directory. */
export const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/** The parts of a cargo configuration that set Rust flags. */
export interface CargoConfig {
	readonly build?: { readonly rustflags?: readonly string[] };
	readonly target?: Readonly<Record<string, { readonly rustflags?: readonly string[] }>>;
}

/** What a build of a binding records beside it. */
export interface BindingRecord {
	/** The binding's file name, such as `atomic_natives.linux-x64-gnu.node`. */
	readonly binding: string;
	/** The SHA-256 digest of the binding's bytes. */
	readonly sha256: string;
	/** The Rust target it was built for, such as `x86_64-unknown-linux-gnu`. */
	readonly target: string;
	/** The Rust flags the build gave cargo. */
	readonly rustflags: readonly string[];
	/** A digest of the sources it was built from (see `native-sources.mjs`). */
	readonly sources: string;
}

/** The file name `napi build` gives the binding for Rust target `target`, such as `atomic_natives.linux-x64-gnu.node`. */
export function bindingName(target: string): string {
	const [arch = "", , system = "", abi = ""] = target.split("-");
	const cpu = arch === "x86_64" ? "x64" : arch === "aarch64" ? "arm64" : undefined;
	const platform = system === "darwin" ? "darwin" : system === "windows" ? "win32" : system === "linux" ? "linux" : undefined;
	if (cpu === undefined || platform === undefined) throw new Error(`no binding name for the Rust target ${target}`);
	return `atomic_natives.${platform}-${cpu}${platform === "darwin" ? "" : `-${abi}`}.node`;
}

/**
 * The Rust flags this repository builds `target` with, as cargo picks them from `config`: `target.<target>.rustflags`,
 * else `build.rustflags`.
 */
export function repoRustflags(config: CargoConfig, target: string): string[] {
	for (const [key, entry] of Object.entries(config.target ?? {}))
		if (key.startsWith("cfg(") && entry.rustflags !== undefined)
			throw new Error(
				`.cargo/config.toml sets rustflags for ${key}; the native build reads only target.<triple>.rustflags and build.rustflags`,
			);
	return [...(config.target?.[target]?.rustflags ?? config.build?.rustflags ?? [])];
}

/** The Rust flags this repository's `.cargo/config.toml` sets for `target`. */
export function readRepoRustflags(target: string, root = repoRoot): string[] {
	const file = `${root}/.cargo/config.toml`;
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return repoRustflags({}, target);
		throw error;
	}
	return repoRustflags(Bun.TOML.parse(raw) as CargoConfig, target);
}

/**
 * `env` for a cargo build with exactly `flags`. RUSTFLAGS takes precedence over every cargo configuration file, the
 * user's own and any above the checkout, so it is set even when `flags` is empty; CARGO_ENCODED_RUSTFLAGS, which would
 * take precedence over RUSTFLAGS, is left out. On Windows, where a variable's name matches in any case, both go in every
 * spelling (such as `Cargo_Encoded_Rustflags`) before RUSTFLAGS is set.
 */
export function pinnedRustEnv(
	env: NodeJS.ProcessEnv,
	flags: readonly string[],
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const spaced = flags.find((flag) => /\s/u.test(flag));
	if (spaced !== undefined) throw new Error(`the Rust flag "${spaced}" holds a space, which RUSTFLAGS cannot carry`);
	const flagVariables = new Set(["CARGO_ENCODED_RUSTFLAGS", "RUSTFLAGS"]);
	const isFlagVariable = (name: string) => flagVariables.has(platform === "win32" ? name.toUpperCase() : name);
	const kept = Object.entries(env).filter(([name]) => !isFlagVariable(name));
	return { ...Object.fromEntries(kept), RUSTFLAGS: flags.join(" ") };
}

/** Directories under the sources that hold no source: build output, dependencies and Git's own files. */
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", "target", "dist"]);

/**
 * The digest of the sources a binding is built from: each file's path and content, with CRLF line ends read as LF, so a
 * Windows checkout, where Git writes CRLF, and a Linux one of the same commit agree.
 */
export function nativeSourcesDigest(root = repoRoot): string {
	const hash = createHash("sha256");
	const nonBlock = process.platform !== "win32" && typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
	const visit = (relative: string): void => {
		const absolute = join(root, relative);
		for (let attempt = 0; attempt < 3; attempt += 1) {
			try {
				const entries = readdirSync(absolute).sort();
				for (const entry of entries) if (!SKIPPED_DIRECTORIES.has(entry)) visit(`${relative}/${entry}`);
				return;
			} catch (error) {
				const code = errnoCode(error);
				if (code === "ENOENT") {
					hash.update(`${relative}\0<missing>\n`);
					return;
				}
				if (code !== "ENOTDIR") throw error;
			}
			let fd: number;
			try {
				fd = openSync(absolute, constants.O_RDONLY | nonBlock);
			} catch (error) {
				const code = errnoCode(error);
				if (code === "ENOENT") {
					hash.update(`${relative}\0<missing>\n`);
					return;
				}
				if (code === "EISDIR") continue;
				throw error;
			}
			let isDirectory = false;
			try {
				const info = fstatSync(fd);
				if (info.isDirectory()) {
					isDirectory = true;
				} else if (!info.isFile()) {
					throw new Error(`Refusing to hash non-regular file in native sources: ${absolute}`);
				} else {
					const content = readFileSync(fd).toString("latin1").replaceAll("\r\n", "\n");
					hash.update(`${relative}\0${createHash("sha256").update(content, "latin1").digest("hex")}\n`);
					return;
				}
			} finally {
				closeSync(fd);
			}
			if (isDirectory) continue;
		}
		throw new Error(`Path changed repeatedly while hashing native sources: ${absolute}`);
	};
	for (const source of BINDING_SOURCES) visit(source);
	return hash.digest("hex");
}

const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Writes the record of a build of `file` for `target` with `rustflags` beside it. */
export function writeBindingRecord(file: string, target: string, rustflags: readonly string[], root = repoRoot): void {
	const record: BindingRecord = {
		binding: basename(file),
		sha256: sha256(file),
		target,
		rustflags,
		sources: nativeSourcesDigest(root),
	};
	const recordFile = `${file}.build.json`;
	const tmpFile = join(dirname(recordFile), `.${basename(recordFile)}.${process.pid}.${randomUUID()}.tmp`);
	const fd = openSync(tmpFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
	let closed = false;
	try {
		writeFileSync(fd, `${JSON.stringify(record, null, "\t")}\n`, "utf8");
		closeSync(fd);
		closed = true;
		renameSync(tmpFile, recordFile);
	} catch (error) {
		if (!closed) closeSync(fd);
		try {
			unlinkSync(tmpFile);
		} catch {}
		throw error;
	}
}

/** Parses `raw` as a whole build record, or returns `undefined` when invalid. */
function parseRecord(raw: string): BindingRecord | undefined {
	let record: Partial<BindingRecord>;
	try {
		record = JSON.parse(raw);
	} catch {
		return undefined;
	}
	const text = (value: unknown) => typeof value === "string";
	if (
		record === null ||
		typeof record !== "object" ||
		!text(record.binding) ||
		!text(record.sha256) ||
		!text(record.target) ||
		!text(record.sources) ||
		!Array.isArray(record.rustflags) ||
		!record.rustflags.every(text)
	)
		return undefined;
	return record as BindingRecord;
}

/**
 * Why `file`'s record does not show it was built from the sources in `root` with the repository's Rust flags for its
 * target; empty when it does.
 */
export function bindingProblems(file: string, root = repoRoot): string[] {
	const name = basename(file);
	const recordFile = `${file}.build.json`;
	let actualSha256: string;
	try {
		actualSha256 = sha256(file);
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return [`${name} is missing`];
		throw error;
	}
	let rawRecord: string;
	try {
		rawRecord = readFileSync(recordFile, "utf8");
	} catch (error) {
		if (errnoCode(error) === "ENOENT")
			return [`${name} has no build record (${name}.build.json beside it), so nothing shows how it was built`];
		return [
			`the build record beside ${name} (${name}.build.json) cannot be read, as after a build that stopped while writing it`,
		];
	}
	const record = parseRecord(rawRecord);
	if (record === undefined)
		return [
			`the build record beside ${name} (${name}.build.json) cannot be read, as after a build that stopped while writing it`,
		];
	const problems: string[] = [];
	const targetBinding = /^(?:x86_64|aarch64)-\w+-(?:darwin|windows|linux)/u.test(record.target)
		? bindingName(record.target)
		: undefined;
	if (record.binding !== name || targetBinding !== name)
		problems.push(`the record beside ${name} is for ${record.binding}, built for ${record.target}`);
	if (record.sha256 !== actualSha256) problems.push(`${name} has other bytes than the build its record describes`);
	const flags = readRepoRustflags(record.target, root);
	if (JSON.stringify(record.rustflags) !== JSON.stringify(flags))
		problems.push(
			`${name} was built with the Rust flags ${JSON.stringify(record.rustflags)}, and this repository builds ${record.target} with ${JSON.stringify(flags)}`,
		);
	if (record.sources !== nativeSourcesDigest(root)) problems.push(`${name} was built from other sources than these`);
	return problems;
}

if (import.meta.main) {
	const files = process.argv.slice(2);
	const problems = files.flatMap((file) => bindingProblems(file));
	if (problems.length > 0) {
		for (const problem of problems) console.error(`Refusing to pack the native binding: ${problem}.`);
		console.error(
			"Build it from this checkout with `npm run build --workspace=@bastani/atomic-natives` on a machine of its platform: the build writes its record beside it.",
		);
		process.exit(1);
	}
	for (const file of files) console.log(`${basename(file)}: built from these sources with this repository's Rust flags`);
}
