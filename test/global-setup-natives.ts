import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { nativeSourcesDigest } from "../packages/natives/scripts/binding-record.ts";
import { npmSpawnPrefix, spawnSyncCollect } from "./helpers/runtime.js";

/**
 * Make `@bastani/atomic-natives` loadable before the suites run, and say so out
 * loud when it is not.
 *
 * `npm ci --ignore-scripts` is the mandated install (AGENTS.md) and the natives
 * workspace has no install hook, so a fresh checkout or a new git worktree has
 * no compiled binding. Since the in-process subagent runner landed,
 * `packages/subagents` reaches the Rust control plane through a *static*
 * import, so that is not a graceful degradation: the bundled extension throws
 * while the module graph is still loading and takes roughly twenty root unit
 * and integration files down with it.
 *
 * The errors name whatever imported the extension — `workflow-stage-bundled-
 * resources`, the in-process runner suites — rather than the missing binding,
 * so the failure reads like a regression in an unrelated subsystem.
 *
 * The generated napi-rs loader makes that worse. Its own miss message says to
 * remove `package-lock.json` and `node_modules` and re-run `npm i`. That advice
 * is wrong here: under `--ignore-scripts`, reinstalling never produces the
 * binding, so a developer who follows it loops. `native/index.js` is generated
 * (`@ts-nocheck`) and would lose a hand edit at the next `napi artifacts`, so
 * the correct instruction has to live here.
 *
 * Shape borrowed from `can1357/oh-my-pi`'s `packages/natives/native/
 * loader-state.js`: report what was tried and give the exact command for the
 * context you are in. Two deliberate differences — this runs at test setup
 * rather than load time, so it can repair the missing case instead of only
 * describing it, and when `<binding>.build.json` shows the loaded `.node` was
 * built from different sources than this checkout's, setup stops the run up
 * front with the rebuild command (falling back to a timestamp warning only
 * when no valid build record matches the binary on disk).
 */

const REPO_ROOT = join(import.meta.dirname, "..");
const NATIVE_DIR = join(REPO_ROOT, "packages", "natives", "native");
const NATIVE_ENTRY = join(NATIVE_DIR, "index.js");
const BUILD_COMMAND = "npm run build --workspace=@bastani/atomic-natives";
/** Sources whose edit invalidates a compiled binding. */
const SOURCE_ROOTS = [join(REPO_ROOT, "crates"), join(REPO_ROOT, "packages", "natives", "scripts")];

function note(lines: readonly string[]): void {
	process.stderr.write(`\n${lines.join("\n")}\n\n`);
}

export type LoadedBindingProbe =
	| { readonly status: "missing" }
	| {
			readonly status: "loaded";
			readonly path: string | null;
			readonly missing: readonly string[];
	  };

const SHA256_HEX = /^[0-9a-f]{64}$/u;

/**
 * Inspects the binding usable *by this host*: whether it loads, which `.node`
 * file `index.js` loaded, and which declared exports are missing.
 *
 * Deliberately a load attempt rather than a filename scan. napi-rs resolves a
 * platform-arch-libc triple through roughly seven hundred lines that also cover
 * musl detection, Android, and WASI; a scan that accepted any `.node` would skip
 * the build when the directory holds only a binding for another platform — a
 * real state after copying a native directory between checkouts or unpacking
 * release artifacts. Requiring the generated entrypoint asks the exact question
 * the suites will ask, so it cannot drift from the loader.
 *
 * The load happens in a CHILD process, and that is the whole point.
 *
 * `globalSetup` runs in vitest's orchestrator, the process that owns the worker
 * pool. Requiring the addon there dlopens it into the orchestrator, which
 * nothing else does: workers load it on demand, in their own processes. On
 * glibc Linux the addon's destructors then run at exit alongside the pool
 * teardown and the process dies with SIGSEGV — every test passing first, then
 * `exit code 139`. It reproduced on every Linux `suites` run and on no macOS or
 * Windows one, which is why local runs never showed it.
 *
 * A child pays one short spawn on a path that already spawns a Rust build when
 * the binding is missing, and the orchestrator never touches the addon.
 *
 * Probe output is framed with a per-call random marker on its own line so
 * unrelated stdout from `NODE_OPTIONS` preloads cannot corrupt it, and a probe
 * that exited 0 is never misread as a load failure.
 */
export function inspectLoadedBinding(entry = NATIVE_ENTRY, env: NodeJS.ProcessEnv = process.env): LoadedBindingProbe {
	if (!existsSync(entry)) return { status: "missing" };
	const marker = `__ATOMIC_NATIVES_PROBE_${randomBytes(8).toString("hex")}__`;
	const probe = spawnSyncCollect(
		[
			process.execPath,
			"-e",
			[
				"const fs = require('node:fs');",
				"const entry = process.argv[1];",
				"const marker = process.argv[2];",
				"const binding = require(entry);",
				"const nodes = [];",
				"const seen = new Set();",
				"const collectNodes = (mod) => {",
				"  if (!mod || seen.has(mod)) return;",
				"  seen.add(mod);",
				"  if (typeof mod.filename === 'string' && mod.filename.toLowerCase().endsWith('.node')) nodes.push(mod);",
				"  for (const child of mod.children || []) collectNodes(child);",
				"};",
				"collectNodes(require.cache[require.resolve(entry)]);",
				"const exact = nodes.filter((mod) => mod.exports === binding);",
				"let loaded = null;",
				"if (exact.length === 1) {",
				"  loaded = exact[0].filename;",
				"} else if (exact.length === 0 && binding !== null && typeof binding === 'object') {",
				"  const refKeys = Object.keys(binding).filter((k) => { const v = binding[k]; return typeof v === 'function' || (typeof v === 'object' && v !== null); });",
				"  if (refKeys.length > 0) {",
				"    const copied = nodes.filter((mod) => mod.exports !== null && typeof mod.exports === 'object' && refKeys.every((k) => mod.exports[k] === binding[k]));",
				"    if (copied.length === 1) loaded = copied[0].filename;",
				"  }",
				"}",
				"const typings = entry.replace(/\\.js$/u, '.d.ts');",
				"const names = fs.existsSync(typings) ? [...fs.readFileSync(typings, 'utf8').matchAll(/^export declare (?:function|class|const enum|enum) (\\w+)/gmu)].map((m) => m[1]) : [];",
				"fs.writeSync(1, '\\n' + marker + JSON.stringify({ path: loaded, missing: names.filter((name) => binding[name] === undefined) }) + '\\n');",
			].join(" "),
			entry,
			marker,
		],
		{ cwd: REPO_ROOT, env },
	);
	if (!probe.success) return { status: "missing" };
	const framed = probe.stdout
		.toString()
		.split(/\r?\n/u)
		.find((line) => line.startsWith(marker));
	if (framed === undefined) return { status: "loaded", path: null, missing: [] };
	try {
		const parsed = JSON.parse(framed.slice(marker.length)) as { path?: unknown; missing?: unknown };
		if (
			(parsed.path !== null && typeof parsed.path !== "string") ||
			!Array.isArray(parsed.missing) ||
			!parsed.missing.every((name) => typeof name === "string")
		) {
			return { status: "loaded", path: null, missing: [] };
		}
		return { status: "loaded", path: parsed.path, missing: parsed.missing };
	} catch {
		return { status: "loaded", path: null, missing: [] };
	}
}

export type RecordedSources = "these" | "others" | "unknown";

function fileSha256(file: string): string | undefined {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch {
		return undefined;
	}
}

export function recordedSources(bindingPath: string, sourcesDigest: () => string): RecordedSources {
	const name = basename(bindingPath);
	let parsed: { binding?: unknown; sha256?: unknown; sources?: unknown };
	try {
		parsed = JSON.parse(readFileSync(`${bindingPath}.build.json`, "utf8")) as {
			binding?: unknown;
			sha256?: unknown;
			sources?: unknown;
		};
	} catch {
		return "unknown";
	}
	if (
		parsed === null ||
		typeof parsed !== "object" ||
		parsed.binding !== name ||
		typeof parsed.sha256 !== "string" ||
		!SHA256_HEX.test(parsed.sha256) ||
		typeof parsed.sources !== "string" ||
		!SHA256_HEX.test(parsed.sources)
	) {
		return "unknown";
	}
	if (fileSha256(bindingPath) !== parsed.sha256) return "unknown";
	return parsed.sources === sourcesDigest() ? "these" : "others";
}

export function otherSourcesMessage(name: string): string {
	return `The native addon ${name} was built from other sources than this checkout's, so the tests would run old native code. Rebuild it, then run the tests again: ${BUILD_COMMAND}`;
}

/** Newest mtime across Rust sources, or 0 when none can be read. */
function newestSourceMtime(): number {
	let newest = 0;
	const visit = (directory: string): void => {
		let entries: string[];
		try {
			entries = readdirSync(directory);
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(directory, entry);
			let stats: ReturnType<typeof statSync>;
			try {
				stats = statSync(path);
			} catch {
				continue;
			}
			if (stats.isDirectory()) {
				if (entry !== "target" && entry !== "node_modules") visit(path);
				continue;
			}
			if (entry.endsWith(".rs") || entry === "Cargo.toml") newest = Math.max(newest, stats.mtimeMs);
		}
	};
	for (const root of SOURCE_ROOTS) visit(root);
	return newest;
}

/** Compiled bindings on disk, for staleness reporting only. */
function bindingFiles(): string[] {
	try {
		return readdirSync(NATIVE_DIR)
			.filter((entry) => entry.endsWith(".node"))
			.map((entry) => join(NATIVE_DIR, entry));
	} catch {
		return [];
	}
}

export default function setup(): void {
	const loaded = inspectLoadedBinding();
	if (loaded.status === "loaded") {
		if (loaded.missing.length > 0) {
			throw new Error(
				`The native addon is older than the sources: it lacks ${loaded.missing.join(", ")}, which the code calls. ` +
					`Rebuild it, then run the tests again: ${BUILD_COMMAND}`,
			);
		}
		if (loaded.path !== null) {
			const sources = recordedSources(loaded.path, () => nativeSourcesDigest(REPO_ROOT));
			if (sources === "others") throw new Error(otherSourcesMessage(basename(loaded.path)));
			if (sources === "these") return;
		}
		// Without a matching build record, fall back to the timestamp warning.
		const newestSource = newestSourceMtime();
		const stale = bindingFiles().filter((binding) => {
			try {
				return statSync(binding).mtimeMs < newestSource;
			} catch {
				return false;
			}
		});
		if (stale.length > 0) {
			note([
				"WARNING: the compiled native binding is older than the Rust sources.",
				...stale.map((binding) => `  stale: ${binding}`),
				"",
				"Tests will run against the binding already on disk. If results look",
				"impossible, rebuild first:",
				`  ${BUILD_COMMAND}`,
			]);
		}
		return;
	}

	const present = bindingFiles();
	note([
		"@bastani/atomic-natives has no binding this host can load, so it is being built now.",
		`  looked in: ${NATIVE_DIR}`,
		...(present.length > 0
			? ["  present but not loadable here:", ...present.map((binding) => `    ${binding}`)]
			: ["  no .node files found"]),
		"",
		"Without it packages/subagents fails at import and takes roughly twenty",
		"unrelated unit and integration files down with it, naming the importer",
		"rather than the binding.",
		"",
		"This happens once per checkout or git worktree, and takes about 35 seconds.",
		`  ${BUILD_COMMAND}`,
	]);

	const result = spawnSyncCollect([...npmSpawnPrefix(), "run", "build", "--workspace=@bastani/atomic-natives"], {
		cwd: REPO_ROOT,
	});

	if (!result.success) {
		throw new Error(
			[
				`Could not build @bastani/atomic-natives (exit ${result.exitCode}).`,
				"",
				`Looked for a loadable binding in: ${NATIVE_DIR}`,
				...(present.length > 0 ? ["Present but not loadable on this host:", ...present.map((b) => `  ${b}`)] : []),
				"",
				result.stderr.toString().trim().split("\n").slice(-12).join("\n"),
				"",
				"The suites cannot run without it: packages/subagents imports the Rust",
				"control plane statically, so the bundled extension fails at import.",
				"",
				"This build needs a stable Rust toolchain with cargo (https://rustup.rs).",
				"The generated napi-rs loader will instead suggest reinstalling with npm;",
				"that cannot work here, because the mandated `npm ci --ignore-scripts`",
				"never runs the build.",
				"",
				`Once cargo is available, run: ${BUILD_COMMAND}`,
			].join("\n"),
		);
	}

	if (inspectLoadedBinding().status !== "loaded") {
		throw new Error(
			`${BUILD_COMMAND} reported success but produced no binding this host can load in ${NATIVE_DIR}. Run it directly to see why.`,
		);
	}
}
