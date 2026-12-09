/**
 * Shared chunk naming, release compatibility re-exports, and startup chunk grouping for `split-dist.mjs`.
 *
 * A shared file is named by the first of the package's own modules it holds, by path, and by the names it exports:
 * not by its content. An install updated in place keeps the name of every shared file whose first module and exports
 * stay the same, so a process still running from the earlier install, which loaded the file under that name, finds in
 * it every name the new code imports from it. A file whose exports change gets another name: such a process loads the
 * new code's copy of it beside the one it holds.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { codeStringLiteral } from "./code-string-literal.mjs";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Eight base-32 characters of the SHA-256 of `key`. */
export function groupName(key) {
	const bytes = createHash("sha256").update(key).digest();
	let name = "";
	for (let index = 0; index < 8; index++) name += BASE32[(bytes[index] ?? 0) % 32];
	return name;
}

/**
 * The name of the shared file `stem` from its metafile entry: its inputs, its exports and, for a file that only
 * re-exports a dynamically imported module and holds no module of its own, that module.
 *
 * @param {string} stem
 * @param {{ inputs: Record<string, unknown>, exports: readonly string[], entryPoint?: string }} meta
 * @param {string} output
 */
export function sharedFileName(stem, meta, output) {
	// The package's own modules first: an inlined dependency's update must not rename a file.
	const inputs = Object.keys(meta.inputs).sort();
	const own = inputs.filter((input) => input.startsWith("dist/"));
	const members = own.length > 0 ? own : inputs;
	const first = members.length > 0 ? `module:${members[0]}` : `entry:${meta.entryPoint ?? output}`;
	return `${stem}-${groupName(`${first}\0${[...meta.exports].sort().join(",")}`)}.js`;
}

/**
 * The files to write so that each shared file `released` names, which a recorded earlier release imports on demand,
 * is still there when this split does not write it: one that re-exports the names that release's file exported from the
 * shared (or compiled thread-entry) file this split writes for the same module (the same stem), which exports every one
 * of them. A process of that release imports such a file by its name, and must find this build's code of that module,
 * not a second copy. Fails, naming the file and the names this split's files of that stem lack, when no file of this
 * split, or more than one, can stand for it.
 *
 * @param {readonly { version: string, path: string, names: readonly string[] }[]} released
 * @param {readonly { file: string, stem: string, exports: readonly string[] }[]} outputs
 * @param {string} directory the shared files' directory below `dist`
 * @returns {{ path: string, contents: string }[]}
 */
export function compatSharedFiles(released, outputs, directory) {
	const written = new Set(outputs.map((output) => `${directory}/${output.file}`));
	/** @type {Map<string, { path: string, contents: string }>} */
	const files = new Map();
	for (const { version, path, names } of released) {
		if (written.has(path) || files.has(path)) continue;
		const stem = new RegExp(`^${directory}/([^/]+)-[A-Z2-7]{8}\\.js$`).exec(path)?.[1];
		const candidates = outputs.filter(
			(output) => output.stem === stem && names.every((name) => output.exports.includes(name)),
		);
		if (candidates.length > 1)
			throw new Error(
				`split-dist: ${version} imports dist/${path} on demand, and more than one shared file of this build holds its module with its exports (${names.join(", ")})`,
			);
		if (candidates.length === 0) {
			const sameStem = outputs.filter((output) => output.stem === stem);
			const missing = names.filter((name) => !sameStem.some((output) => output.exports.includes(name)));
			const holders = `this build's ${stem} file${sameStem.length === 1 ? "" : "s"}`;
			const found =
				sameStem.length === 0
					? `this build writes no ${stem} file.`
					: missing.length > 0
						? `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing from ${holders}. The split keeps such a name exported while one module of this package, and only one, declares and exports it.`
						: `no one of ${holders} exports all of them.`;
			throw new Error(
				`split-dist: ${version} imports dist/${path} on demand, and no shared file of this build holds its module with its exports: ${found} A process of ${version} still running from an install updated in place would fail that import.`,
			);
		}
		const file = path.slice(directory.length + 1);
		const specifier = candidates[0].file.startsWith(".") ? candidates[0].file : `./${candidates[0].file}`;
		files.set(path, {
			path,
			contents: `export { ${[...names].sort().join(", ")} } from ${codeStringLiteral(specifier)};\n//# sourceMappingURL=${file}.map\n`,
		});
		files.set(`${path}.map`, {
			path: `${path}.map`,
			contents: `${JSON.stringify({ version: 3, file, sources: [], names: [], mappings: "" })}\n`,
		});
	}
	return [...files.values()];
}

/**
 * Maps a condensed-DAG topological depth inside a given `ownerMask` partition monotonically into compact startup layers
 * so `mainCore` forms ~12-15 balanced (~400-950 KB) acyclic chunks for `write-startup-stages.mjs`.
 * Monotonicity (`d1 <= d2 => bucket(m, d1) <= bucket(m, d2)`) guarantees strictly acyclic inter-layer static edges.
 *
 * @param {number} depth
 * @param {number} [ownerMask]
 * @returns {number}
 */
export function startupDepthBucket(depth, ownerMask = 0) {
	if (ownerMask === 0) {
		if (depth <= 0) return 0;
		if (depth === 1) return 1;
		if (depth === 2) return 2;
		if (depth === 3) return 3;
		if (depth === 4) return 4;
		return 5;
	}
	if (ownerMask === 8) {
		return depth <= 5 ? 0 : 1;
	}
	if (ownerMask === 15) {
		return depth <= 29 ? 0 : 1;
	}
	return 0;
}

/**
 * Partitions bundled non-inline modules into strictly disjoint tiers so startup loads ~15-20 shared files instead of
 * ~130-170 per-entry Venn-diagram shards, while keeping the early-editor path (`elig` and `shell`) ultra-lightweight,
 * preserving acyclic startup-stage layers without `strictExecutionOrder` (`__esmMin`), keeping body-edit/private-leaf
 * filename stability and owner-entry private-leaf containment, and isolating lazy/cold features.
 *
 * @param {readonly string[]} allIds Every bundled module id in the graph.
 * @param {ReadonlySet<string>} inlineEntryIds Entry module ids kept inline in their own entry files (`cli.js` + `OWNER_ENTRIES`).
 * @param {readonly string[]} ownerEntryIds `OWNER_ENTRIES` module ids (external singletons that sit between shared chunks).
 * @param {{
 *   cli: readonly string[],
 *   prewarm: readonly string[],
 *   elig: readonly string[],
 *   shell: readonly string[],
 *   stages: readonly string[],
 *   http: readonly string[],
 *   settingsStartup: readonly string[],
 *   main: readonly string[],
 *   modeInteractive: readonly string[],
 *   modeRpc: readonly string[],
 *   sdk: readonly string[],
 * }} tierRoots
 * @param {(id: string) => readonly string[]} staticDepsOf Static bundled dependencies of `id` (mapping owner externals back to their module id).
 * @returns {Map<string, string>} Map from non-inline module id to its chunk group name (omitted for lazy / owner-private modules).
 */
export function assignStartupGroups(allIds, inlineEntryIds, ownerEntryIds, tierRoots, staticDepsOf) {
	const bundled = new Set(allIds);
	const ownerBit = new Map(ownerEntryIds.map((id, i) => [id, 1 << i]));
	/** @param {readonly string[]} roots */
	const staticReach = (roots) => {
		const seen = new Set();
		const stack = roots.filter((id) => bundled.has(id));
		while (stack.length > 0) {
			const id = /** @type {string} */ (stack.pop());
			if (seen.has(id)) continue;
			seen.add(id);
			for (const dep of staticDepsOf(id)) {
				if (bundled.has(dep) && !seen.has(dep)) stack.push(dep);
			}
		}
		return seen;
	};

	const cliReach = staticReach(tierRoots.cli);
	const prewarmReach = staticReach(tierRoots.prewarm);
	const eligReach = staticReach(tierRoots.elig);
	const shellReach = staticReach(tierRoots.shell);
	const stagesReach = staticReach(tierRoots.stages);
	const httpReach = staticReach(tierRoots.http);
	const settingsStartupReach = staticReach(tierRoots.settingsStartup);
	const mainReach = staticReach(tierRoots.main);
	const interactiveReach = staticReach(tierRoots.modeInteractive);
	const rpcReach = staticReach(tierRoots.modeRpc);
	const sdkReach = staticReach(tierRoots.sdk);

	// Modules imported ONLY by an OWNER_ENTRY (never by any other module in the graph) stay ungrouped so Rolldown
	// bundles them directly inside that owner entry file (preserving owner-entry single-file encapsulation).
	/** @type {Map<string, Set<string>>} */
	const globalImporters = new Map();
	for (const id of allIds) {
		for (const dep of staticDepsOf(id)) {
			if (!bundled.has(dep) || dep === id) continue;
			let set = globalImporters.get(dep);
			if (!set) {
				set = new Set();
				globalImporters.set(dep, set);
			}
			set.add(id);
		}
	}
	const ownerPrivate = new Set();
	for (let changed = true; changed; ) {
		changed = false;
		for (const id of allIds) {
			if (inlineEntryIds.has(id) || ownerPrivate.has(id)) continue;
			const importers = globalImporters.get(id);
			if (!importers || importers.size === 0) continue;
			if ([...importers].every((imp) => ownerBit.has(imp) || ownerPrivate.has(imp))) {
				ownerPrivate.add(id);
				changed = true;
			}
		}
	}

	/** @type {Map<string, string>} */
	const groups = new Map();
	/** @type {Set<string>} */
	const mainCore = new Set();

	for (const id of allIds) {
		if (inlineEntryIds.has(id) || ownerPrivate.has(id)) continue;
		const inCli = cliReach.has(id);
		const inPrewarm = prewarmReach.has(id);
		const inElig = eligReach.has(id);
		const inShell = shellReach.has(id);
		const inStages = stagesReach.has(id);
		const inHttp = httpReach.has(id);
		const inSettingsStartup = settingsStartupReach.has(id);
		const inMain = mainReach.has(id);
		const inInteractive = interactiveReach.has(id);
		const inRpc = rpcReach.has(id);
		const inSdk = sdkReach.has(id);

		// Pre-editor phases P0 (cli) -> P1a (prewarm) -> P1b (elig) -> P2 (shell) -> P3a (stages) and standalone
		// `http-dispatcher` / `settings-startup` stay strictly phase-monotone: no earlier phase ever pulls modules
		// exclusive to a later phase, standalone entries never pull `startup-0-*` or unrelated UI/lockfile code, and
		// an engine child (which loads P0 + P3b, skipping P2 shell) never pulls P2-only shell modules.
		if (inCli) {
			groups.set(id, "p0-cli");
		} else if (inPrewarm && inElig) {
			groups.set(id, "p1-shared");
		} else if (inPrewarm) {
			groups.set(id, "p1a-prewarm");
		} else if (inElig && inShell) {
			// Tiny helpers shared between eligibility and startup-shell, isolated from `p1b-elig`'s lockfile deps so
			// standalone `startup-shell` never pulls `proper-lockfile`.
			groups.set(id, "p1-elig-shell");
		} else if (inElig) {
			groups.set(id, "p1b-elig");
		} else if (inShell && inHttp) {
			// Tiny shared constants (e.g. `core/settings-defaults.js`) used by both `startup-shell` and
			// `http-dispatcher`, kept out of `p2-shell-main` so standalone `http-dispatcher` never pulls TUI/theme.
			groups.set(id, "p2-common");
		} else if (inShell && inMain) {
			// Modules shared by both `startup-shell` and `main` so neither loads anything exclusive to the other.
			groups.set(id, "p2-shell-main");
		} else if (inShell) {
			groups.set(id, "p2-shell");
		} else if (inStages && !inMain && !inHttp && !inSettingsStartup && !inInteractive && !inRpc && !inSdk) {
			groups.set(id, "p3a-stages");
		} else if (inHttp) {
			// Split `undici`'s lazy CJS wrapper (`http-undici`) from `core/http-dispatcher` (`http`) so `startup-stages`
			// loads `http-undici` (defining `require_undici` without executing it) in stage 1 and yields to the early
			// editor for key echo before `core/http-dispatcher` executes `require_undici()` in stage 2.
			groups.set(id, /(?:^|\/)node_modules\/undici\//.test(id.replace(/\\/g, "/")) ? "http-undici" : "http");
		} else if (inSettingsStartup) {
			// `cli/settings-startup` (~6 tiny error/config helpers + chalk), strictly isolated from `startup-0-*`.
			groups.set(id, "settings-startup");
		} else if (inMain) {
			mainCore.add(id);
		} else if (inInteractive && inRpc) {
			groups.set(id, "mode-shared");
		} else if (inInteractive && inSdk) {
			groups.set(id, "mode-interactive-sdk");
		} else if (inRpc && inSdk) {
			groups.set(id, "mode-rpc-sdk");
		} else if (inInteractive) {
			groups.set(id, "mode-interactive");
		} else if (inRpc) {
			groups.set(id, "mode-rpc");
		} else if (inSdk) {
			groups.set(id, "sdk");
		}
	}

	// Guarantee acyclicity across `OWNER_ENTRIES` for every non-`mainCore` tier too: if a non-`mainCore` group contains
	// both callers reaching an owner entry `O` (`u ->+ O`) and modules strictly downstream of `O` (`O ->+ v`), refine
	// that group by the bitmask of crossing owners so callers (`mask > 0`) and callees (`mask === 0`) never share a
	// chunk and create a `group -> O -> group` static import cycle.
	if (ownerEntryIds.length > 0 && groups.size > 0) {
		/** @type {Map<string, number>} */
		const globalOwnerUpMask = new Map();
		/** @type {Map<string, number>} */
		const globalOwnerDownMask = new Map();
		for (const ownerId of ownerEntryIds) {
			if (!bundled.has(ownerId)) continue;
			const bit = ownerBit.get(ownerId) ?? 0;
			// Reverse BFS along `globalImporters`: every module that statically reaches `ownerId`.
			const upSeen = new Set([ownerId]);
			const upStack = [ownerId];
			while (upStack.length > 0) {
				const cur = /** @type {string} */ (upStack.pop());
				for (const imp of globalImporters.get(cur) ?? []) {
					if (upSeen.has(imp)) continue;
					upSeen.add(imp);
					globalOwnerUpMask.set(imp, (globalOwnerUpMask.get(imp) ?? 0) | bit);
					upStack.push(imp);
				}
			}
			// Forward BFS from `staticDepsOf(ownerId)`: every module strictly downstream of `ownerId`.
			const downSeen = new Set();
			const downStack = [...staticDepsOf(ownerId)].filter((dep) => bundled.has(dep) && dep !== ownerId);
			while (downStack.length > 0) {
				const cur = /** @type {string} */ (downStack.pop());
				if (downSeen.has(cur)) continue;
				downSeen.add(cur);
				globalOwnerDownMask.set(cur, (globalOwnerDownMask.get(cur) ?? 0) | bit);
				for (const dep of staticDepsOf(cur)) {
					if (bundled.has(dep) && !downSeen.has(dep) && dep !== ownerId) downStack.push(dep);
				}
			}
		}
		/** @type {Map<string, { up: number, down: number, members: string[] }>} */
		const byGroup = new Map();
		for (const [id, group] of groups) {
			let entry = byGroup.get(group);
			if (!entry) {
				entry = { up: 0, down: 0, members: [] };
				byGroup.set(group, entry);
			}
			entry.up |= globalOwnerUpMask.get(id) ?? 0;
			entry.down |= globalOwnerDownMask.get(id) ?? 0;
			entry.members.push(id);
		}
		for (const [group, { up, down, members }] of byGroup) {
			const crossing = up & down;
			if (crossing === 0) continue;
			for (const id of members) {
				const mask = (globalOwnerUpMask.get(id) ?? 0) & crossing;
				if (mask !== 0) groups.set(id, `${group}-${mask}`);
			}
		}
	}

	if (mainCore.size === 0) return groups;

	// Include main-reachable inline entries (such as OWNER_ENTRIES and intermediate SPLIT_ENTRIES) AND owner-private
	// modules in the DAG analysis so every transitive edge through an entry file is seen when computing ownerMask,
	// depths, and private-leaf contraction — guaranteeing zero TDZ cycles and zero synthetic exports on entry files.
	/** @type {Set<string>} */
	const graphNodes = new Set(mainCore);
	for (const entryId of inlineEntryIds) {
		if (mainReach.has(entryId)) graphNodes.add(entryId);
	}
	for (const privId of ownerPrivate) {
		if (mainReach.has(privId)) graphNodes.add(privId);
	}

	// Build induced static subgraph on `graphNodes`.
	/** @type {Map<string, string[]>} */
	const outEdges = new Map();
	/** @type {Map<string, Set<string>>} */
	const inEdges = new Map();
	for (const id of graphNodes) {
		outEdges.set(id, []);
		inEdges.set(id, new Set());
	}
	for (const id of graphNodes) {
		const seenDep = new Set();
		for (const dep of staticDepsOf(id)) {
			if (!graphNodes.has(dep) || dep === id || seenDep.has(dep)) continue;
			seenDep.add(dep);
			outEdges.get(id)?.push(dep);
			inEdges.get(dep)?.add(id);
		}
	}

	// Contract private single-importer leaves into their sole non-entry parent so adding a helper leaf module imported
	// by one existing module never increments any existing module's topological depth or shifts chunk boundaries.
	/** @type {Map<string, string>} */
	const contractedInto = new Map();
	/** @type {Set<string>} */
	const active = new Set(graphNodes);
	for (let changed = true; changed; ) {
		changed = false;
		for (const id of [...active].sort()) {
			if (inlineEntryIds.has(id) || ownerPrivate.has(id)) continue;
			const deps = (outEdges.get(id) ?? []).filter((d) => active.has(d));
			if (deps.length !== 0) continue;
			const parents = [...(inEdges.get(id) ?? [])].filter((p) => active.has(p));
			if (parents.length !== 1 || globalImporters.get(id)?.size !== 1) continue;
			const soleParent = /** @type {string} */ (parents[0]);
			if (inlineEntryIds.has(soleParent) || ownerPrivate.has(soleParent)) continue;
			contractedInto.set(id, soleParent);
			active.delete(id);
			changed = true;
		}
	}

	// Tarjan's strongly connected components on the contracted `active` graph.
	/** @type {Map<string, number>} */
	const indexMap = new Map();
	/** @type {Map<string, number>} */
	const lowlink = new Map();
	/** @type {string[]} */
	const tarjanStack = [];
	/** @type {Set<string>} */
	const onStack = new Set();
	/** @type {string[][]} */
	const sccs = [];
	/** @type {Map<string, number>} */
	const sccOf = new Map();
	let nextIndex = 0;

	/** @param {string} v */
	const strongConnect = (v) => {
		indexMap.set(v, nextIndex);
		lowlink.set(v, nextIndex);
		nextIndex++;
		tarjanStack.push(v);
		onStack.add(v);
		for (const w of (outEdges.get(v) ?? []).filter((d) => active.has(d))) {
			if (!indexMap.has(w)) {
				strongConnect(w);
				lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
			} else if (onStack.has(w)) {
				lowlink.set(v, Math.min(lowlink.get(v) ?? 0, indexMap.get(w) ?? 0));
			}
		}
		if (lowlink.get(v) === indexMap.get(v)) {
			const sccId = sccs.length;
			const members = [];
			while (true) {
				const w = /** @type {string} */ (tarjanStack.pop());
				onStack.delete(w);
				sccOf.set(w, sccId);
				members.push(w);
				if (w === v) break;
			}
			sccs.push(members);
		}
	};

	for (const id of [...active].sort()) {
		if (!indexMap.has(id)) strongConnect(id);
	}

	// Tarjan emits SCCs in reverse topological order: every dependency SCC already has a smaller index than its caller.
	// Compute both topological depth and the bitmask of `OWNER_ENTRIES` reachable from each SCC.
	/** @type {number[]} */
	const sccDepth = new Array(sccs.length).fill(0);
	/** @type {number[]} */
	const sccOwnerMask = new Array(sccs.length).fill(0);
	for (let i = 0; i < sccs.length; i++) {
		let d = 0;
		let mask = 0;
		for (const u of sccs[i] ?? []) {
			mask |= ownerBit.get(u) ?? 0;
			for (const w of outEdges.get(u) ?? []) {
				if (!active.has(w)) continue;
				const depScc = sccOf.get(w);
				if (depScc !== undefined && depScc !== i) {
					d = Math.max(d, (sccDepth[depScc] ?? 0) + 1);
					mask |= sccOwnerMask[depScc] ?? 0;
				}
			}
		}
		sccDepth[i] = d;
		sccOwnerMask[i] = mask;
	}

	for (const id of active) {
		if (!mainCore.has(id)) continue;
		const scc = sccOf.get(id) ?? 0;
		const mask = sccOwnerMask[scc] ?? 0;
		const bucket = startupDepthBucket(sccDepth[scc] ?? 0, mask);
		groups.set(id, `startup-${mask}-${bucket}`);
	}

	// Resolve contracted private leaves to their ancestor's assigned startup layer.
	/** @param {string} id */
	const resolveGroup = (id) => {
		let cur = id;
		while (!groups.has(cur) && contractedInto.has(cur)) {
			cur = /** @type {string} */ (contractedInto.get(cur));
		}
		return groups.get(cur) ?? "startup-0-0";
	};
	for (const id of contractedInto.keys()) {
		groups.set(id, resolveGroup(id));
	}

	foldNestedOwnerMaskGroups(groups, mainReach, bundled, staticDepsOf, [
		cliReach,
		prewarmReach,
		eligReach,
		shellReach,
		stagesReach,
		httpReach,
		settingsStartupReach,
		mainReach,
		interactiveReach,
		rpcReach,
		sdkReach,
	]);
	return groups;
}

/** The owner mask of a single-layer `startup-<mask>-0` group, or `undefined` for every other group. */
function singleLayerOwnerMask(group) {
	const match = /^startup-(\d+)-0$/u.exec(group);
	if (!match) return undefined;
	const mask = Number(match[1]);
	return startupDepthBucket(Number.MAX_SAFE_INTEGER, mask) === 0 ? mask : undefined;
}

/** Number of owner entries in `mask`. */
function ownerCount(mask) {
	let count = 0;
	for (let rest = mask; rest !== 0; rest &= rest - 1) count++;
	return count;
}

/**
 * Whether the shared file of `group` imports itself again through other files main loads, each module counted in the
 * file it goes to: its group's shared file, or its own file when it has no group (entries, owner-private modules).
 *
 * @param {string} group
 * @param {Iterable<string>} ids
 * @param {ReadonlyMap<string, string>} groups
 * @param {ReadonlySet<string>} bundled
 * @param {(id: string) => readonly string[]} staticDepsOf
 */
function groupOnImportCycle(group, ids, groups, bundled, staticDepsOf) {
	const fileOf = (id) => groups.get(id) ?? `module:${id}`;
	/** @type {Map<string, Set<string>>} */
	const edges = new Map();
	for (const id of ids) {
		const from = fileOf(id);
		for (const dep of staticDepsOf(id)) {
			if (!bundled.has(dep)) continue;
			const to = fileOf(dep);
			if (to === from) continue;
			const targets = edges.get(from);
			if (targets) targets.add(to);
			else edges.set(from, new Set([to]));
		}
	}
	const seen = new Set();
	const stack = [...(edges.get(group) ?? [])];
	while (stack.length > 0) {
		const file = /** @type {string} */ (stack.pop());
		if (file === group) return true;
		if (seen.has(file)) continue;
		seen.add(file);
		stack.push(...(edges.get(file) ?? []));
	}
	return false;
}

/**
 * Folds each single-layer owner-mask startup group into the group of the smallest owner mask that strictly contains
 * its own, so a mask that only a few modules have (one that lost an owner when code that led to it was removed) does
 * not cost startup a file of its own. A group folds only into one that every entry tier loads exactly when it loads
 * the folded group, so no entry loads a byte it did not load before, and only when the merged file then imports
 * nothing that imports it back.
 *
 * @param {Map<string, string>} groups
 * @param {ReadonlySet<string>} mainReach
 * @param {ReadonlySet<string>} bundled
 * @param {(id: string) => readonly string[]} staticDepsOf
 * @param {readonly ReadonlySet<string>[]} tierReaches
 */
function foldNestedOwnerMaskGroups(groups, mainReach, bundled, staticDepsOf, tierReaches) {
	/** @type {Map<string, string[]>} */
	const members = new Map();
	for (const [id, group] of groups) {
		if (singleLayerOwnerMask(group) === undefined) continue;
		const list = members.get(group);
		if (list) list.push(id);
		else members.set(group, [id]);
	}
	if (members.size < 2) return;
	const tiersOf = (group) =>
		tierReaches
			.map((reach, index) => ((members.get(group) ?? []).some((id) => reach.has(id)) ? index : -1))
			.filter((index) => index >= 0)
			.join(",");
	const byMask = [...members.keys()].sort((a, b) => {
		const maskA = /** @type {number} */ (singleLayerOwnerMask(a));
		const maskB = /** @type {number} */ (singleLayerOwnerMask(b));
		return ownerCount(maskA) - ownerCount(maskB) || maskA - maskB;
	});
	for (const group of byMask) {
		const mask = /** @type {number} */ (singleLayerOwnerMask(group));
		const target = byMask.find((other) => {
			const otherMask = /** @type {number} */ (singleLayerOwnerMask(other));
			return other !== group && (otherMask & mask) === mask && members.has(other) && members.has(group);
		});
		if (target === undefined || tiersOf(target) !== tiersOf(group)) continue;
		const moved = members.get(group) ?? [];
		for (const id of moved) groups.set(id, target);
		if (!groupOnImportCycle(target, mainReach, groups, bundled, staticDepsOf)) {
			members.get(target)?.push(...moved);
			members.delete(group);
		} else {
			for (const id of moved) groups.set(id, group);
		}
	}
}

/** Placeholder string literal in `engine-prewarm.ts` replaced at build time with the split build's 30-hex digest. */
export const PREWARM_BUILD_STAMP_MARK = "__ATOMIC_PREWARM_BUILD_STAMP__";
/** Matches either an unstamped or previously stamped `PREWARM_BUILD_STAMP` string assignment. */
export const PREWARM_BUILD_STAMP_ASSIGNMENT =
	/\bPREWARM_BUILD_STAMP\s*=\s*"(?:__ATOMIC_PREWARM_BUILD_STAMP__|[0-9a-f]{30})"/gu;

/**
 * Deterministic 30-hex SHA-256 build digest of all `.js` chunks in a build, sorted by binary UTF-16 code-unit order so
 * the digest is identical across locales (`LANG=C`, `LANG=tr_TR`, etc.). Normalizes the stamp slot before hashing so
 * the stamp itself never enters the digest (and re-hashing an already-stamped tree stays idempotent) while any code
 * edit (including body-only edits to `engine-prewarm.ts`) still changes it.
 *
 * @param {readonly { type?: string, fileName: string, code?: string }[]} outputs
 * @returns {string}
 */
export function computePrewarmBuildStamp(outputs) {
	const quotedMark = codeStringLiteral(PREWARM_BUILD_STAMP_MARK);
	const hash = createHash("sha256");
	const chunks = [...outputs]
		.filter(
			(entry) =>
				(entry.type === undefined || entry.type === "chunk") &&
				entry.fileName.endsWith(".js") &&
				typeof entry.code === "string",
		)
		.sort((left, right) => (left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0));
	for (const item of chunks) {
		const normalized = item.code
			.replaceAll(quotedMark, '""')
			.replace(PREWARM_BUILD_STAMP_ASSIGNMENT, 'PREWARM_BUILD_STAMP = ""');
		hash.update(item.fileName);
		hash.update("\0");
		hash.update(normalized);
		hash.update("\0");
	}
	return hash.digest("hex").slice(0, PREWARM_BUILD_STAMP_MARK.length);
}

/**
 * Replaces the quoted {@link PREWARM_BUILD_STAMP_MARK} literal (or, when `allowRestamp` is true, an existing 30-hex
 * `PREWARM_BUILD_STAMP` assignment) in `contents` using {@link codeStringLiteral} (exact same 32-character literal
 * length, preserving source-map columns) and verifies no raw marker remains.
 *
 * @param {string} contents
 * @param {string} stamp
 * @param {{ allowRestamp?: boolean }} [options]
 * @returns {{ contents: string, stamped: boolean }}
 */
export function stampPrewarmBuildChunk(contents, stamp, options = {}) {
	const quotedMark = codeStringLiteral(PREWARM_BUILD_STAMP_MARK);
	const stampedLiteral = codeStringLiteral(stamp);
	let stamped = false;
	let next = contents;
	if (next.includes(quotedMark)) {
		next = next.replaceAll(quotedMark, stampedLiteral);
		stamped = true;
	} else if (options.allowRestamp && PREWARM_BUILD_STAMP_ASSIGNMENT.test(next)) {
		PREWARM_BUILD_STAMP_ASSIGNMENT.lastIndex = 0;
		next = next.replace(PREWARM_BUILD_STAMP_ASSIGNMENT, `PREWARM_BUILD_STAMP = ${stampedLiteral}`);
		stamped = true;
	}
	PREWARM_BUILD_STAMP_ASSIGNMENT.lastIndex = 0;
	if (next.includes(PREWARM_BUILD_STAMP_MARK)) {
		throw new Error(`split-dist: retained an unrewritten ${PREWARM_BUILD_STAMP_MARK} stamp`);
	}
	return { contents: next, stamped };
}

/** Whether `candidate` resolves strictly inside `dist` (no `..` escape or cross-root path). */
function isWithinDist(dist, candidate) {
	const rel = relative(dist, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Builds the Rolldown `resolveId` hook for `split-dist.mjs`. Every virtual entry, virtual target inside `dist`, and
 * `COMPILED_ENTRIES` fallback carries `packageJsonPath` so Rolldown always applies this package's `"type": "module"`
 * ESM-to-CJS interop (`__toESM(require_x(), 1)`) regardless of which concurrent importer resolves a module first.
 *
 * @param {{
 *   packageDir: string,
 *   dist: string,
 *   compiledEntriesDir: string,
 *   virtualEntryPrefix: string,
 *   virtualCompatPrefix: string,
 *   virtualKeep: string,
 *   distPathMark: string,
 *   compiledModules: ReadonlySet<string>,
 *   owners: ReadonlySet<string>,
 *   virtualEntryTargets: ReadonlySet<string>,
 *   inlinedPackages: readonly string[],
 *   emittedDynamicNodeModules: Set<string>,
 *   nodeModulesExternalImports: Map<string, Set<string>>,
 *   exists?: (path: string) => boolean,
 * }} options
 */
export function createSplitDistResolveId({
	packageDir,
	dist,
	compiledEntriesDir,
	virtualEntryPrefix,
	virtualCompatPrefix,
	virtualKeep,
	distPathMark,
	compiledModules,
	owners,
	virtualEntryTargets,
	inlinedPackages,
	emittedDynamicNodeModules,
	nodeModulesExternalImports,
	exists = existsSync,
}) {
	const packageJsonPath = join(packageDir, "package.json");
	const toPosix = (value) => value.split(sep).join("/");
	const normalizeId = (id) => (id.startsWith("\0") ? id : id.split("?")[0]);
	const packageOf = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

	return async function resolveId(source, importer, extra = {}) {
		if (
			source.startsWith(virtualEntryPrefix) ||
			source.startsWith(virtualCompatPrefix) ||
			source === virtualKeep
		) {
			return { id: source, packageJsonPath, moduleSideEffects: true };
		}
		if (!importer) return null;
		// Resolve virtual entries' targets through this package's package.json so whichever concurrent importer reaches
		// a module first, Rolldown knows it is in this ESM package (`__toESM(require_x(), 1)`). Keep already-resolved
		// absolute paths inside `dist` at their exact lexical ID (matching `compiledEntries` keys even through symlinks)
		// with `moduleSideEffects: true`, and delegate bare specifiers (e.g. `import "undici"`) to `this.resolve`.
		if (
			importer === virtualKeep ||
			importer.startsWith(virtualEntryPrefix) ||
			importer.startsWith(virtualCompatPrefix)
		) {
			if (isAbsolute(source)) {
				return isWithinDist(dist, source) ? { id: source, packageJsonPath, moduleSideEffects: true } : null;
			}
			return this.resolve(source, packageJsonPath, { ...extra, skipSelf: true });
		}
		const cleanImporter = normalizeId(importer);
		const recordNodeModuleExternal = (specifier) => {
			if (/(?:^|\/)node_modules\//.test(toPosix(cleanImporter))) {
				let set = nodeModulesExternalImports.get(cleanImporter);
				if (!set) {
					set = new Set();
					nodeModulesExternalImports.set(cleanImporter, set);
				}
				set.add(specifier);
			}
		};
		if (/^\.{1,2}\//.test(source)) {
			if (!isWithinDist(dist, cleanImporter)) {
				if (extra.kind === "dynamic-import") {
					const resolved = await this.resolve(source, importer, { ...extra, skipSelf: true });
					if (resolved && !resolved.external && !emittedDynamicNodeModules.has(resolved.id)) {
						emittedDynamicNodeModules.add(resolved.id);
						this.emitFile({ type: "chunk", id: resolved.id, preserveSignature: "allow-extension" });
					}
					return resolved;
				}
				return null;
			}
			const resolvedTargetPath = join(dirname(cleanImporter), source);
			if (!isWithinDist(dist, resolvedTargetPath)) return null;
			const target = toPosix(relative(dist, resolvedTargetPath));
			if (compiledModules.has(target) || owners.has(target)) {
				return { id: `${distPathMark}${target}`, external: true };
			}
			// Keep dynamic `import("./...")` calls targeting a split entry pointing at that entry's own path
			// (e.g. `cli.js` dynamically importing `utils/startup-stages.js`, `main.js`, `startup-shell.js`,
			// `http-dispatcher.js`, etc.) so `write-startup-files.mjs`, `write-startup-stages.mjs`, and
			// lazy-loaded entries preserve their exact dynamic import boundary.
			if (extra.kind === "dynamic-import" && virtualEntryTargets.has(target)) {
				return { id: `${virtualEntryPrefix}${target.slice(0, -3)}`, packageJsonPath, moduleSideEffects: true };
			}
			const file = join(dist, target);
			if (!exists(file) && exists(join(compiledEntriesDir, target))) {
				return { id: file, packageJsonPath, moduleSideEffects: true };
			}
			return null;
		}
		if (isAbsolute(source)) return null;
		if (isBuiltin(source)) return { id: source, external: true };
		if (inlinedPackages.includes(packageOf(source))) {
			if (extra.kind === "dynamic-import") {
				const resolved = await this.resolve(source, importer, { ...extra, skipSelf: true });
				if (resolved && !resolved.external && !emittedDynamicNodeModules.has(resolved.id)) {
					emittedDynamicNodeModules.add(resolved.id);
					this.emitFile({ type: "chunk", id: resolved.id, preserveSignature: "allow-extension" });
				}
				return resolved;
			}
			return null;
		}
		recordNodeModuleExternal(source);
		return { id: source, external: true };
	};
}
