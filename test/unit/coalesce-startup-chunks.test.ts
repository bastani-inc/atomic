import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "vitest";
import { assignStartupGroups, startupDepthBucket } from "../../packages/coding-agent/scripts/split-dist-names.mjs";
import { moduleDir, spawnSyncCollect } from "../helpers/runtime.js";

const ROOT = resolve(moduleDir(import.meta.url), "../..");
const DIST = join(ROOT, "packages/coding-agent/dist");
const CHILD_TIMEOUT_MS = 60_000;
const builtTest = existsSync(join(DIST, "startup-files.json")) ? test : test.skip;

test("startupDepthBucket is monotonically non-decreasing for every ownerMask partition", () => {
	for (const mask of [0, 8, 10, 12, 14, 15]) {
		let prev = -1;
		for (let depth = 0; depth <= 40; depth++) {
			const bucket = startupDepthBucket(depth, mask);
			assert.ok(bucket >= prev, `bucket regressed for mask=${mask} at depth=${depth}: ${prev} -> ${bucket}`);
			prev = bucket;
		}
	}
});

test("assignStartupGroups keeps phases and tiers disjoint, isolates http/settingsStartup/mode overlaps, tracks owner-private transitive edges, and contracts private leaves", () => {
	const baseGraph: Record<string, string[]> = {
		cli: ["cliDep"],
		cliDep: [],
		prewarm: ["cliDep", "p1Both", "prewarmOnly"],
		p1Both: [],
		prewarmOnly: [],
		elig: ["cliDep", "p1Both", "eligShellBoth", "eligOnly"],
		eligShellBoth: [],
		eligOnly: [],
		shell: ["cliDep", "eligShellBoth", "shellHttpBoth", "shellMainBoth", "shellOnly"],
		shellHttpBoth: [],
		shellMainBoth: [],
		shellOnly: [],
		stages: ["stagesOnly"],
		stagesOnly: [],
		http: ["shellHttpBoth", "httpOnly", "node_modules/undici/index.js"],
		httpOnly: [],
		"node_modules/undici/index.js": [],
		settingsStartup: ["settingsStartupOnly"],
		settingsStartupOnly: [],
		main: ["ownerA", "mainTop", "shellMainBoth", "http", "settingsStartup"],
		ownerA: ["ownerPrivate", "baseDep"],
		ownerPrivate: ["sharedThroughOwnerPrivate"],
		sharedThroughOwnerPrivate: [],
		baseDep: [],
		mainTop: ["midDep", "sharedThroughOwnerPrivate"],
		midDep: ["baseDep"],
		interactive: ["interOnly", "modeBoth"],
		interOnly: [],
		modeBoth: [],
		rpc: ["rpcOnly", "modeBoth"],
		rpcOnly: [],
		sdk: ["sdkOnly"],
		sdkOnly: [],
		lazyFeature: ["lazyDep"],
		lazyDep: [],
	};
	const run = (graph: Record<string, string[]>) =>
		assignStartupGroups(
			Object.keys(graph),
			new Set(["cli", "ownerA"]),
			["ownerA"],
			{
				cli: ["cli"],
				prewarm: ["prewarm"],
				elig: ["elig"],
				shell: ["shell"],
				stages: ["stages"],
				http: ["http"],
				settingsStartup: ["settingsStartup"],
				main: ["main"],
				modeInteractive: ["interactive"],
				modeRpc: ["rpc"],
				sdk: ["sdk"],
			},
			(id) => graph[id] ?? [],
		);

	const g1 = run(baseGraph);
	assert.equal(g1.get("cliDep"), "p0-cli");
	assert.equal(g1.get("p1Both"), "p1-shared");
	assert.equal(g1.get("prewarmOnly"), "p1a-prewarm");
	assert.equal(g1.get("eligShellBoth"), "p1-elig-shell");
	assert.equal(g1.get("eligOnly"), "p1b-elig");
	assert.equal(g1.get("shellHttpBoth"), "p2-common");
	assert.equal(g1.get("shellMainBoth"), "p2-shell-main");
	assert.equal(g1.get("shellOnly"), "p2-shell");
	assert.equal(g1.get("stagesOnly"), "p3a-stages");
	assert.equal(g1.get("httpOnly"), "http");
	assert.equal(g1.get("node_modules/undici/index.js"), "http-undici");
	assert.equal(g1.get("settingsStartupOnly"), "settings-startup");
	// Mode overlaps go to mode-shared so rpc never pulls interOnly and interactive never pulls rpcOnly.
	assert.equal(g1.get("modeBoth"), "mode-shared");
	assert.equal(g1.get("interOnly"), "mode-interactive");
	assert.equal(g1.get("rpcOnly"), "mode-rpc");
	assert.equal(g1.get("sdkOnly"), "sdk");
	// Lazy modules stay ungrouped (undefined).
	assert.equal(g1.get("lazyFeature"), undefined);
	assert.equal(g1.get("lazyDep"), undefined);
	// Owner entry and its private leaf stay ungrouped so the owner entry stays self-contained.
	assert.equal(g1.get("ownerA"), undefined);
	assert.equal(g1.get("ownerPrivate"), undefined);
	// Caller of ownerA (`main`) has a different ownerMask from ownerA's dependency (`baseDep`) -> acyclic across ownerA.
	assert.notEqual(g1.get("main"), g1.get("baseDep"));
	// A module reached both through `ownerA -> ownerPrivate` and directly from `mainTop` MUST NOT be contracted into
	// `mainTop` (that would create a TDZ cycle through `ownerA`); it must stay in the base ownerMask=0 layer.
	assert.equal(g1.get("sharedThroughOwnerPrivate"), "startup-0-0");

	// Adding a single-importer private leaf under `baseDep` contracts into `baseDep`'s group without shifting any other group.
	const withPrivateLeaf: Record<string, string[]> = {
		...baseGraph,
		baseDep: ["zzPrivateLeaf"],
		zzPrivateLeaf: [],
	};
	const g2 = run(withPrivateLeaf);
	assert.equal(g2.get("zzPrivateLeaf"), g1.get("baseDep"));
	for (const [id, group] of g1) {
		assert.equal(g2.get(id), group, `adding a private leaf must not shift group of ${id}`);
	}

	// Non-mainCore tiers (like `settings-startup`) that statically import an OWNER_ENTRY must not place both the
	// caller of the owner entry and a shared dependency downstream of that owner entry in the same chunk group
	// (which would create a `group -> owner -> group` static import cycle).
	const withSettingsOwnerCycleRisk: Record<string, string[]> = {
		...baseGraph,
		settingsStartup: ["settingsStartupOnly", "ownerA"],
		ownerA: ["ownerPrivate", "baseDep", "ownerSharedDep"],
		ownerSharedDep: [],
		mainTop: ["midDep", "sharedThroughOwnerPrivate", "ownerSharedDep"],
	};
	const g3 = run(withSettingsOwnerCycleRisk);
	assert.notEqual(
		g3.get("settingsStartup"),
		g3.get("ownerSharedDep"),
		"caller of ownerA and downstream dep of ownerA in settings-startup must be split to stay strictly acyclic",
	);
	assert.equal(g3.get("settingsStartupOnly"), "settings-startup");
	assert.equal(g3.get("ownerSharedDep"), "settings-startup");
});

test("assignStartupGroups folds a startup group into the one whose owner mask contains its own only when no entry loads one without the other and no owner it adds imports it", () => {
	const tierRoots = {
		cli: [],
		prewarm: [],
		elig: [],
		shell: [],
		stages: [],
		http: [],
		settingsStartup: [],
		main: ["main"],
		modeInteractive: [],
		modeRpc: [],
		sdk: ["sdkEntry"],
	};
	const run = (graph: Record<string, string[]>) =>
		assignStartupGroups(
			Object.keys(graph),
			new Set(["ownerA", "ownerB"]),
			["ownerA", "ownerB"],
			tierRoots,
			(id) => graph[id] ?? [],
		);
	// `both` reaches both owners (mask 3) and `onlyA` reaches ownerA alone (mask 1); main loads both.
	const nested: Record<string, string[]> = {
		main: ["both", "onlyA"],
		both: ["ownerA", "ownerB"],
		onlyA: ["ownerA"],
		ownerA: [],
		ownerB: [],
		sdkEntry: [],
	};
	const folded = run(nested);
	assert.equal(folded.get("both"), "startup-3-0");
	assert.equal(folded.get("onlyA"), "startup-3-0", "a nested mask's group goes into its superset's file");

	// ownerB, which the merged file would import, imports onlyA: merging would make a file -> ownerB -> file cycle.
	const ownerImportsIt = run({ ...nested, ownerB: ["onlyA"] });
	assert.equal(ownerImportsIt.get("both"), "startup-3-0");
	assert.equal(ownerImportsIt.get("onlyA"), "startup-1-0");

	// The SDK loads onlyA but not both: merging would make it load both too.
	const sdkLoadsOne = run({ ...nested, sdkEntry: ["onlyA"] });
	assert.equal(sdkLoadsOne.get("both"), "startup-3-0");
	assert.equal(sdkLoadsOne.get("onlyA"), "startup-1-0");
});

/** Groups the modules of `graph` as the split does, with `owners` as the owner entries and the given entry tiers. */
function groupsOf(
	graph: Record<string, string[]>,
	owners: string[],
	roots: { sdk?: string[]; modeRpc?: string[] } = {},
): Map<string, string> {
	return assignStartupGroups(
		Object.keys(graph),
		new Set(owners),
		owners,
		{
			cli: [],
			prewarm: [],
			elig: [],
			shell: [],
			stages: [],
			http: [],
			settingsStartup: [],
			main: ["main"],
			modeInteractive: [],
			modeRpc: roots.modeRpc ?? [],
			sdk: roots.sdk ?? [],
		},
		(id) => graph[id] ?? [],
	);
}

test("a startup group folds into the containing group with the fewest owners, not the one first in mask order", () => {
	// Owners A, B, C and D are 1, 2, 4 and 8. m1 reaches A (mask 1); m9 reaches A and D (9); m7 reaches A, B and C (7).
	// 7 comes before 9 by value but has more owners. The SDK loads m1 and m9, not m7, so m1 folds only into m9's file.
	const groups = groupsOf(
		{
			main: ["m7", "m9", "m1"],
			m7: ["A", "B", "C"],
			m9: ["A", "D"],
			m1: ["A"],
			A: [],
			B: [],
			C: [],
			D: [],
			sdkEntry: ["m1", "m9"],
		},
		["A", "B", "C", "D"],
		{ sdk: ["sdkEntry"] },
	);
	assert.equal(groups.get("m1"), "startup-9-0");
	assert.equal(groups.get("m9"), "startup-9-0");
	assert.equal(groups.get("m7"), "startup-7-0");
});

test("between containing groups with as many owners, a startup group folds into the one with the smaller mask", () => {
	// m3 (mask 3) and m5 (mask 5) both contain m1's mask 1 with two owners each; the SDK loads m1 and m3, not m5.
	const groups = groupsOf(
		{
			main: ["m5", "m3", "m1"],
			m5: ["A", "C"],
			m3: ["A", "B"],
			m1: ["A"],
			A: [],
			B: [],
			C: [],
			sdkEntry: ["m1", "m3"],
		},
		["A", "B", "C"],
		{ sdk: ["sdkEntry"] },
	);
	assert.equal(groups.get("m1"), "startup-3-0");
	assert.equal(groups.get("m3"), "startup-3-0");
	assert.equal(groups.get("m5"), "startup-7-0", "main's own group, mask 7, takes m5: every entry loads both");
});

test("a startup group never folds into one whose owner mask does not contain its own", () => {
	// mA reaches A alone and mB reaches B alone; the SDK loads both, so each stays out of main's group (mask 3).
	const groups = groupsOf(
		{ main: ["mA", "mB"], mA: ["A"], mB: ["B"], A: [], B: [], sdkEntry: ["mA", "mB"] },
		["A", "B"],
		{ sdk: ["sdkEntry"] },
	);
	assert.equal(groups.get("mA"), "startup-1-0");
	assert.equal(groups.get("mB"), "startup-2-0");
	assert.equal(groups.get("main"), "startup-3-0");
});

test("owner masks of two digits fold, and a mask whose modules span two startup layers never does", () => {
	// C and D are owners 4 and 8. mC (mask 4) folds into mCD's group (mask 12). Mask 8 spans two layers by depth, so
	// mD keeps its own group even though mask 12 contains it.
	const groups = groupsOf(
		{
			main: ["mC", "mD", "mCD"],
			mC: ["C"],
			mD: ["D"],
			mCD: ["C", "D"],
			A: [],
			B: [],
			C: [],
			D: [],
			sdkEntry: ["mC", "mD", "mCD"],
		},
		["A", "B", "C", "D"],
		{ sdk: ["sdkEntry"] },
	);
	assert.equal(groups.get("mC"), "startup-12-0");
	assert.equal(groups.get("mD"), "startup-8-0");
	assert.equal(groups.get("mCD"), "startup-12-0");
});

test("every module of a folded group moves with it, through each fold of a chain", () => {
	// Masks 1 (m1, m1b), 3 (m3) and 7 (m7 and main): every entry loads them all, so 1 folds into 3 and 3 into 7.
	const groups = groupsOf(
		{
			main: ["m1", "m1b", "m3", "m7"],
			m1: ["A"],
			m1b: ["A"],
			m3: ["A", "B"],
			m7: ["A", "B", "C"],
			A: [],
			B: [],
			C: [],
		},
		["A", "B", "C"],
	);
	for (const id of ["main", "m1", "m1b", "m3", "m7"]) assert.equal(groups.get(id), "startup-7-0", id);
});

test("a group's entries are every entry that loads any of its modules, so a fold adds no file to any entry", () => {
	// The SDK loads m1, and m3 but not m3b, of mask 3's group: it loads that group's file already, so m1 folds in.
	const foldsIn = groupsOf(
		{
			main: ["m1", "m3", "m3b"],
			m1: ["A"],
			m3: ["A", "B"],
			m3b: ["A", "B"],
			A: [],
			B: [],
			sdkEntry: ["m1", "m3"],
		},
		["A", "B"],
		{ sdk: ["sdkEntry"] },
	);
	assert.equal(foldsIn.get("m1"), "startup-3-0");
	// The SDK loads m1 and RPC mode loads m3: each would load a file it does not load today, so nothing folds.
	const stays = groupsOf(
		{ main: ["m1", "m3"], m1: ["A"], m3: ["A", "B"], A: [], B: [], sdkEntry: ["m1"], rpcEntry: ["m3"] },
		["A", "B"],
		{ sdk: ["sdkEntry"], modeRpc: ["rpcEntry"] },
	);
	assert.equal(stays.get("m1"), "startup-1-0");
	assert.equal(stays.get("m3"), "startup-3-0");
});

test("a fold counts each entry file on its own when it looks for a cycle back to the merged file", () => {
	// Owner C imports mAB. Folding mA into mAB's file (mask 3) imports A and B, neither of which leads back: it folds.
	// Folding that file into main's (mask 7) would import C, which imports mAB back: that fold is undone.
	const groups = groupsOf({ main: ["C", "mA", "mAB"], mA: ["A"], mAB: ["A", "B"], A: [], B: [], C: ["mAB"] }, [
		"A",
		"B",
		"C",
	]);
	assert.equal(groups.get("mA"), "startup-3-0");
	assert.equal(groups.get("mAB"), "startup-3-0");
	assert.equal(groups.get("main"), "startup-7-0");
});

test("a cycle back to the merged file is found through any of the file's imports, not only its last", () => {
	// As above, with both importing ownerB before ownerA: ownerB imports onlyA back, so onlyA stays out of both's file.
	const groups = groupsOf(
		{
			main: ["both", "onlyA"],
			both: ["ownerB", "ownerA"],
			onlyA: ["ownerA"],
			ownerA: [],
			ownerB: ["onlyA"],
		},
		["ownerA", "ownerB"],
	);
	assert.equal(groups.get("both"), "startup-3-0");
	assert.equal(groups.get("onlyA"), "startup-1-0");
});

test("looking for a cycle back to the merged file ends when the files it imports import each other", () => {
	// Owners A and B import each other; mABC's file imports A. mC (mask 4) folds into it: nothing leads back to it.
	const groups = groupsOf({ main: ["mC", "mABC"], mC: ["C"], mABC: ["A", "C"], A: ["B"], B: ["A"], C: [] }, [
		"A",
		"B",
		"C",
	]);
	assert.equal(groups.get("mC"), "startup-7-0");
	assert.equal(groups.get("mABC"), "startup-7-0");
});

builtTest(
	"dist/startup-files.json loads <= 35 dist/_shared chunks instead of ~130-170 Venn-diagram shards and keeps >= 8 startup stages",
	() => {
		const list = JSON.parse(readFileSync(join(DIST, "startup-files.json"), "utf8")) as {
			packages: [string, number][];
			files: [number, string][];
		};
		const sharedStartup = list.files
			.filter(([index, file]) => list.packages[index]?.[0] === "@bastani/atomic" && file.startsWith("dist/_shared/"))
			.map(([, file]) => file);
		assert.ok(
			sharedStartup.length <= 35,
			`expected <= 35 dist/_shared startup chunks, got ${sharedStartup.length}: ${sharedStartup.slice(0, 10).join(", ")}`,
		);
		const stages = JSON.parse(readFileSync(join(DIST, "startup-stages/stages.json"), "utf8")) as {
			stages: number;
		};
		assert.ok(
			stages.stages >= 8,
			`expected >= 8 startup stages for early-editor responsiveness, got ${stages.stages}`,
		);
	},
);

builtTest("all emitted dist JS files form a strictly acyclic static import graph", () => {
	const importRe = /^(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;
	const graph = new Map<string, string[]>();
	const scan = (rel: string) => {
		const code = readFileSync(join(DIST, rel), "utf8");
		const deps: string[] = [];
		for (const m of code.matchAll(importRe)) {
			const spec = m[1];
			if (!spec?.startsWith(".")) continue;
			const resolved = posix.normalize(posix.join(posix.dirname(rel), spec));
			if (resolved.endsWith(".js")) deps.push(resolved);
		}
		graph.set(rel, [...new Set(deps)]);
	};
	for (const file of readdirSync(join(DIST, "_shared")).filter((f) => f.endsWith(".js"))) {
		scan(`_shared/${file}`);
	}
	const walk = (dir: string, prefix = "") => {
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			if (ent.name === "_shared" || ent.name === "builtin" || ent.name === "startup-stages") continue;
			const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
			if (ent.isDirectory()) walk(join(dir, ent.name), rel);
			else if (ent.name.endsWith(".js")) scan(rel);
		}
	};
	walk(DIST);
	const state = new Map<string, number>();
	const stack: string[] = [];
	const cycles: string[][] = [];
	const dfs = (u: string) => {
		state.set(u, 1);
		stack.push(u);
		for (const v of graph.get(u) ?? []) {
			if (!graph.has(v)) continue;
			const st = state.get(v) ?? 0;
			if (st === 1) cycles.push([...stack.slice(stack.indexOf(v)), v]);
			else if (st === 0) dfs(v);
		}
		stack.pop();
		state.set(u, 2);
	};
	for (const u of [...graph.keys()].sort()) {
		if ((state.get(u) ?? 0) === 0) dfs(u);
	}
	assert.deepEqual(
		cycles,
		[],
		`expected 0 static import cycles across ${graph.size} dist JS files, found: ${cycles
			.slice(0, 3)
			.map((c) => c.join(" -> "))
			.join("; ")}`,
	);
});

builtTest(
	"pre-editor phases, standalone http-dispatcher/settings-startup, main, and SDK preserve phase isolation and compat singletons",
	() => {
		const audit = (entry: string): { shared: string[]; files: number; kb: number; externals: string[] } => {
			const script = `import { registerHooks } from "node:module";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
const shared = [];
const externals = new Set();
let files = 0, bytes = 0;
registerHooks({
	load(url, ctx, next) {
		if (url.startsWith("file:")) {
			const p = fileURLToPath(url);
			files++; bytes += statSync(p).size;
			if (url.includes("/dist/_shared/")) shared.push(p.split(/[/\\\\]/).at(-1));
			const nm = p.replace(/\\\\/g, "/").match(/node_modules\\/((?:@[^/]+\\/)?[^/]+)/);
			if (nm) externals.add(nm[1]);
		}
		return next(url, ctx);
	},
});
await import(${JSON.stringify(pathToFileURL(join(DIST, entry)).href)});
console.log(JSON.stringify({ shared, files, kb: Math.round(bytes / 1024), externals: [...externals].sort() }));`;
			const res = spawnSyncCollect([process.execPath, "--input-type=module", "-e", script], {
				cwd: ROOT,
				env: { ...process.env, NODE_OPTIONS: "" },
				timeout: CHILD_TIMEOUT_MS,
			});
			assert.equal(res.exitCode, 0, res.stderr.toString());
			return JSON.parse(res.stdout.toString()) as {
				shared: string[];
				files: number;
				kb: number;
				externals: string[];
			};
		};

		const prewarm = audit("modes/interactive-engine/engine-prewarm.js");
		assert.equal(
			prewarm.shared.filter((f) => f.startsWith("startup-")).length,
			0,
			`engine-prewarm pulled startup-* chunks: ${prewarm.shared.join(", ")}`,
		);
		assert.ok(prewarm.kb <= 250, `expected engine-prewarm <= 250 KB, got ${prewarm.kb} KB`);

		const elig = audit("modes/interactive/startup-shell-eligibility.js");
		assert.equal(
			elig.shared.filter((f) => f.startsWith("startup-")).length,
			0,
			`startup-shell-eligibility pulled startup-* chunks: ${elig.shared.join(", ")}`,
		);
		// 402 KB once child-process.ts leaves Atomic's credentials out of every program it starts (#7298), 404 KB
		// once the trust store's lock-wait error reads its wait in words through atomic-ai's duration formatter (#7467), and
		// 408 KB once the trust and settings stores resolve their files without reading the folders above them (#7452), and
		// 412 KB once a read of the trust store without its lock waits for a save that left trust.json missing on Windows
		// (#4952), and 415 KB once a load on demand recognizes Bun 1.5's error for a module an update removed as well as Bun
		// 1.4's (#8237).
		assert.ok(elig.kb <= 415, `expected startup-shell-eligibility <= 415 KB, got ${elig.kb} KB`);

		const shell = audit("modes/interactive/startup-shell.js");
		assert.equal(
			shell.shared.filter((f) => f.startsWith("startup-")).length,
			0,
			`startup-shell pulled startup-* chunks: ${shell.shared.join(", ")}`,
		);
		assert.ok(
			shell.shared.length <= 6,
			`expected <= 6 dist/_shared chunks for startup-shell, got ${shell.shared.length}: ${shell.shared.join(", ")}`,
		);
		assert.ok(
			!shell.externals.includes("proper-lockfile"),
			`standalone startup-shell must not pull proper-lockfile: ${shell.externals.join(", ")}`,
		);

		const http = audit("core/http-dispatcher.js");
		assert.equal(
			http.shared.filter((f) => f.startsWith("startup-") || f.startsWith("p2-shell")).length,
			0,
			`core/http-dispatcher pulled startup/shell chunks: ${http.shared.join(", ")}`,
		);
		assert.ok(
			http.shared.length <= 5,
			`expected <= 5 dist/_shared chunks for http-dispatcher, got ${http.shared.length}`,
		);

		const settingsStartup = audit("cli/settings-startup.js");
		assert.equal(
			settingsStartup.shared.filter((f) => f.startsWith("startup-")).length,
			0,
			`cli/settings-startup pulled startup-* chunks: ${settingsStartup.shared.join(", ")}`,
		);
		assert.ok(settingsStartup.kb <= 100, `expected cli/settings-startup <= 100 KB, got ${settingsStartup.kb} KB`);

		const main = audit("main.js");
		assert.ok(main.shared.length <= 25, `expected <= 25 dist/_shared chunks for main.js, got ${main.shared.length}`);

		// Importing the SDK entry must never execute rpc-entry (which would launch RPC mode and hang).
		const sdk = audit("index.js");
		assert.ok(sdk.shared.length <= 32, `expected <= 32 dist/_shared chunks for index.js, got ${sdk.shared.length}`);

		// Compat shared file for compile-cache-warmup-host must re-export the exact same bundled singleton as p0-cli,
		// not a duplicate copy from dist/utils/compile-cache-warmup-host.js.
		const singletonScript = `import { readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
const dir = ${JSON.stringify(join(DIST, "_shared"))};
const p0 = readdirSync(dir).find((f) => f.startsWith("p0-cli-") && f.endsWith(".js"));
const compat = await import(pathToFileURL(dir + "/compile-cache-warmup-host-OQZHHQ2Z.js").href);
const p0Mod = await import(pathToFileURL(dir + "/" + p0).href);
const threadMod = await import(${JSON.stringify(pathToFileURL(join(DIST, "utils/compile-cache-warmup-host.js")).href)});
console.log(JSON.stringify({ sameAsBundled: compat.warmCompileCache === p0Mod.warmCompileCache, distinctFromThread: compat.warmCompileCache !== threadMod.warmCompileCache }));`;
		const sRes = spawnSyncCollect([process.execPath, "--input-type=module", "-e", singletonScript], {
			cwd: ROOT,
			env: { ...process.env, NODE_OPTIONS: "" },
			timeout: CHILD_TIMEOUT_MS,
		});
		assert.equal(sRes.exitCode, 0, sRes.stderr.toString());
		assert.deepEqual(JSON.parse(sRes.stdout.toString()), {
			sameAsBundled: true,
			distinctFromThread: true,
		});
	},
	CHILD_TIMEOUT_MS,
);

builtTest("virtual facade split entries overwrite pre-split tsc source maps and link their .js.map files", () => {
	for (const entry of ["main.js", "index.js", "modes/interactive/startup-shell.js", "modes/rpc/rpc-mode.js"]) {
		const jsPath = join(DIST, entry);
		const mapPath = `${jsPath}.map`;
		const base = entry.slice(entry.lastIndexOf("/") + 1);
		const js = readFileSync(jsPath, "utf8");
		assert.ok(
			js.includes(`//# sourceMappingURL=${base}.map`),
			`expected ${entry} to reference //# sourceMappingURL=${base}.map`,
		);
		assert.ok(existsSync(mapPath), `expected ${entry}.map to exist`);
		const rawMap = readFileSync(mapPath, "utf8");
		assert.ok(
			rawMap.length < 1024,
			`expected ${entry}.map to be a compact facade map (< 1 KB), got ${rawMap.length} bytes (stale pre-split tsc map?)`,
		);
		const parsed = JSON.parse(rawMap) as { version?: number; file?: string; sources?: unknown[] };
		assert.equal(parsed.version, 3);
		assert.equal(parsed.file, base);
	}
});

builtTest(
	"early startup stages 0 and 1 keep bundled undici lazy so keystrokes echo before require_undici() executes",
	() => {
		const stage0 = readFileSync(join(DIST, "startup-stages/0.js"), "utf8");
		const stage1 = readFileSync(join(DIST, "startup-stages/1.js"), "utf8");
		assert.ok(
			!/http-dispatcher\.js/.test(stage0) && !/http-dispatcher\.js/.test(stage1),
			`stages 0 and 1 must not eagerly evaluate http-dispatcher.js:\nstage0:\n${stage0}\nstage1:\n${stage1}`,
		);
		const earlyShared = [...`${stage0}\n${stage1}`.matchAll(/\.\.\/_shared\/([^"']+\.js)/g)].map((m) => m[1]);
		assert.ok(
			earlyShared.length > 0,
			`expected stages 0..1 to load a _shared chunk:\nstage0:\n${stage0}\nstage1:\n${stage1}`,
		);
		for (const file of earlyShared) {
			assert.ok(
				file.startsWith("http-undici-"),
				`expected stages 0..1 to load only the lazy http-undici wrapper (not eager http-dispatcher), got ${file}`,
			);
			const code = readFileSync(join(DIST, "_shared", file), "utf8");
			assert.ok(
				!/\b__toESM\s*\(\s*require_undici\s*\(\s*\)\s*\)/.test(code),
				`early startup chunk ${file} must define require_undici lazily without executing it at top level`,
			);
		}
	},
);
