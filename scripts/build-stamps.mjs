// Content-hash stamps that let `npm run build` skip a step whose inputs and outputs are unchanged.
//
// A step's input hash covers the content of every input file plus caller-supplied keys (toolchain
// versions, environment variables, upstream output fingerprints), and its stamp lists the input files,
// so a removed one is noticed. Its output fingerprint covers the path and content of every output file,
// so a deleted, added or rewritten output forces the step to run again, also when the new file has the
// old one's size and modification time. A stamp is written only after the step succeeds.
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const STAMP_VERSION = 2;

/** Directory names never walked as inputs: dependencies, build output and VCS metadata. */
const SKIPPED_INPUT_DIRECTORIES = new Set([".git", "node_modules", "dist", "target"]);

/**
 * @typedef {object} PathSpec
 * @property {string} path Repository-relative path, using `/` separators.
 * @property {(relativePath: string) => boolean} [exclude] Skips matching repository-relative files.
 * @property {(relativePath: string) => boolean} [match] Keeps only matching repository-relative files.
 */

/** @param {string | PathSpec} spec @returns {PathSpec} */
function normalizeSpec(spec) {
	return typeof spec === "string" ? { path: spec } : spec;
}

/**
 * Lists every file below `spec.path` as sorted repository-relative paths, or `undefined` when the path is missing.
 * @param {string} root
 * @param {PathSpec} spec
 * @param {ReadonlySet<string>} skippedDirectories
 * @returns {string[] | undefined}
 */
function listFiles(root, spec, skippedDirectories) {
	const absolute = join(root, spec.path);
	const stats = statSync(absolute, { throwIfNoEntry: false });
	if (!stats) return undefined;
	/** @type {string[]} */
	const files = [];
	/** @param {string} relative */
	const keep = (relative) => (!spec.match || spec.match(relative)) && !spec.exclude?.(relative);
	if (!stats.isDirectory()) {
		if (keep(spec.path)) files.push(spec.path);
		return files;
	}
	/** @param {string} relativeDir */
	const visit = (relativeDir) => {
		for (const entry of readdirSync(join(root, relativeDir), { withFileTypes: true })) {
			const relative = `${relativeDir}/${entry.name}`;
			if (entry.isDirectory()) {
				if (!skippedDirectories.has(entry.name)) visit(relative);
			} else if (keep(relative)) {
				files.push(relative);
			}
		}
	};
	visit(spec.path);
	return files.sort();
}

/** @param {string} absolute */
function hashFile(absolute) {
	const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
	const checkPostOpen = process.platform === "win32" || !noFollow;
	if (checkPostOpen) {
		try {
			return `link:${readlinkSync(absolute)}`;
		} catch (error) {
			const code = /** @type {NodeJS.ErrnoException} */ (error).code;
			if (code === "ENOENT" || code === "ENOTDIR") return "missing";
			if (code !== "EINVAL" && code !== "UNKNOWN") throw error;
		}
	}
	let fd;
	try {
		fd = openSync(absolute, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
	} catch (error) {
		const code = /** @type {NodeJS.ErrnoException} */ (error).code;
		if (code === "ENOENT" || code === "ENOTDIR") return "missing";
		if (code === "ELOOP" || code === "EMLINK") return `link:${readlinkSync(absolute)}`;
		if (code === "EISDIR") return "special";
		if (checkPostOpen && (code === "EPERM" || code === "EACCES")) {
			const linkStat = lstatSync(absolute, { throwIfNoEntry: false });
			if (linkStat?.isSymbolicLink()) return `link:${readlinkSync(absolute)}`;
			if (linkStat && !linkStat.isFile()) return "special";
		}
		throw error;
	}
	try {
		const fdStat = fstatSync(fd, { bigint: true });
		if (!fdStat.isFile()) return "special";
		if (checkPostOpen) {
			const linkStat = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
			if (!linkStat) return "missing";
			if (linkStat.isSymbolicLink()) return `link:${readlinkSync(absolute)}`;
			if (!linkStat.isFile() || linkStat.dev !== fdStat.dev || linkStat.ino !== fdStat.ino) return "special";
		}
		return createHash("sha256").update(readFileSync(fd)).digest("hex");
	} finally {
		closeSync(fd);
	}
}

/**
 * Every input file below `specs`, as sorted repository-relative paths.
 * @param {string} root
 * @param {ReadonlyArray<string | PathSpec>} specs
 * @returns {string[]}
 */
export function listInputFiles(root, specs) {
	return specs.flatMap((raw) => listFiles(root, normalizeSpec(raw), SKIPPED_INPUT_DIRECTORIES) ?? []).sort();
}

/**
 * Hashes the content of every input file together with `keys`.
 * A missing input path contributes a marker, so creating it later changes the hash.
 * @param {string} root
 * @param {ReadonlyArray<string | PathSpec>} specs
 * @param {Record<string, string | undefined>} [keys]
 * @returns {string}
 */
export function hashInputs(root, specs, keys = {}) {
	const hash = createHash("sha256");
	hash.update(
		`stamp-v${STAMP_VERSION}\0${JSON.stringify(Object.entries(keys).sort(([a], [b]) => (a < b ? -1 : 1)))}\n`,
	);
	for (const raw of specs) {
		const spec = normalizeSpec(raw);
		const files = listFiles(root, spec, SKIPPED_INPUT_DIRECTORIES);
		if (!files) {
			hash.update(`${spec.path}\0<missing>\n`);
			continue;
		}
		for (const file of files) hash.update(`${file}\0${hashFile(join(root, file))}\n`);
	}
	return hash.digest("hex");
}

/**
 * Fingerprints output files by path and content. A size or modification time decides nothing: a file
 * replaced by one with other bytes and the same size and time, as `cp -p` or an archive leaves it, changes
 * the fingerprint.
 * @param {string} root
 * @param {ReadonlyArray<string | PathSpec>} specs
 * @returns {{ hash: string, missing: string[] }}
 */
export function fingerprintOutputs(root, specs) {
	const hash = createHash("sha256");
	/** @type {string[]} */
	const missing = [];
	for (const raw of specs) {
		const spec = normalizeSpec(raw);
		const files = listFiles(root, spec, new Set());
		if (!files || files.length === 0) {
			missing.push(spec.path);
			continue;
		}
		for (const file of files) hash.update(`${file}\0${hashFile(join(root, file))}\n`);
	}
	return { hash: hash.digest("hex"), missing };
}

/**
 * @typedef {object} Stamp
 * @property {number} version
 * @property {string} inputHash
 * @property {string[]} inputFiles The input files the step was built from (see `listInputFiles`).
 * @property {string} outputHash
 * @property {number} builtAt When the step last ran, in milliseconds since the epoch.
 */

/** @param {string} path @returns {Stamp | undefined} */
export function readStamp(path) {
	try {
		const stamp = JSON.parse(readFileSync(path, "utf8"));
		return stamp?.version === STAMP_VERSION ? stamp : undefined;
	} catch {
		return undefined;
	}
}

/** @param {string} path @param {{ inputHash: string, inputFiles: string[], outputHash: string, builtAt: number }} stamp */
export function writeStamp(path, stamp) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ version: STAMP_VERSION, ...stamp }, null, "\t")}\n`);
}

/** @param {string} path */
export function removeStamp(path) {
	rmSync(path, { force: true });
}

/**
 * Decides whether a step must run. `reason` is undefined when the step is up to date.
 * `incremental` is true only when the previous outputs and the tools' incremental state are intact and
 * no input file the last build read is gone, so that state (such as a tsBuildInfo file) still describes
 * the outputs and may be reused: a compiler never removes what it wrote for a source that is gone, so
 * only a build from scratch drops it. `missingState` names a piece of that state that is gone. A step
 * with `maxAgeMs`, whose output also depends on data fetched from outside the repository, reruns once
 * its stamp is older than that or dated after `now`, and `stale` is then true.
 * @param {{ force: boolean, stamp: Stamp | undefined, inputHash: string, inputFiles: ReadonlyArray<string>, outputs: { hash: string, missing: string[] }, missingState?: string, maxAgeMs?: number, now?: number }} state
 * @returns {{ reason: string | undefined, incremental: boolean, stale?: true }}
 */
export function decideStep({ force, stamp, inputHash, inputFiles, outputs, missingState, maxAgeMs, now = Date.now() }) {
	if (force) return { reason: "forced", incremental: false };
	if (!stamp) return { reason: "no stamp", incremental: false };
	if (outputs.missing.length > 0) return { reason: `missing output ${outputs.missing[0]}`, incremental: false };
	if (stamp.outputHash !== outputs.hash) return { reason: "outputs changed since the last build", incremental: false };
	if (missingState !== undefined) return { reason: `missing build state ${missingState}`, incremental: false };
	const current = new Set(inputFiles);
	const removed = (Array.isArray(stamp.inputFiles) ? stamp.inputFiles : []).find((file) => !current.has(file));
	if (removed !== undefined) return { reason: `${removed} was removed`, incremental: false };
	if (stamp.inputHash !== inputHash) return { reason: "inputs changed", incremental: true };
	// A stamp dated in the future (the clock moved back) is stale too, so it cannot stay fresh indefinitely.
	const age = now - stamp.builtAt;
	if (maxAgeMs !== undefined && !(age >= 0 && age <= maxAgeMs)) {
		return { reason: `older than ${formatAge(maxAgeMs)}`, incremental: true, stale: true };
	}
	return { reason: undefined, incremental: true };
}

/** @param {number} ms */
export function formatAge(ms) {
	const hours = ms / 3_600_000;
	return hours >= 1 ? `${Math.round(hours)} h` : `${Math.round(ms / 60_000)} min`;
}
