// Covers `npm run build` across the states a checkout goes through: a fresh build, a rebuild, a checkout of another
// commit, `npm ci`, lost split state and --force. A small package stands in for the Atomic package: its compiler
// emits only changed sources and never removes an output, as tsc does, and its splitter overwrites what it splits and
// keeps the compiled copies in its own state, refusing a file it split earlier without that state, as split-dist does.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { build } from "./build.mjs";

const COMPILE = `import fs from "node:fs";
import path from "node:path";
const info = process.argv[process.argv.indexOf("--tsBuildInfoFile") + 1];
const emitted = fs.existsSync(info) ? JSON.parse(fs.readFileSync(info, "utf8")) : {};
fs.mkdirSync("dist", { recursive: true });
for (const name of fs.readdirSync("src")) {
	const source = fs.readFileSync(path.join("src", name), "utf8");
	if (emitted[name] === source) continue;
	fs.writeFileSync(path.join("dist", name.replace(/\\.ts$/, ".js")), "compiled " + source);
	emitted[name] = source;
}
fs.mkdirSync(path.dirname(info), { recursive: true });
fs.writeFileSync(info, JSON.stringify(emitted));
`;

const SPLIT = `import fs from "node:fs";
import path from "node:path";
const stateDir = path.join("node_modules", ".cache", "split");
const stateFile = path.join(stateDir, "state.json");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { facades: {} };
fs.mkdirSync(stateDir, { recursive: true });
for (const name of fs.readdirSync("dist")) {
	const file = path.join("dist", name);
	const text = fs.readFileSync(file, "utf8");
	let compiled = text;
	if (text.startsWith("facade")) {
		if (state.facades[name] !== text) {
			console.error("dist/" + name + " is an earlier split's output");
			process.exit(1);
		}
		compiled = fs.readFileSync(path.join(stateDir, name), "utf8");
	}
	fs.writeFileSync(path.join(stateDir, name), compiled);
	state.facades[name] = "facade of " + compiled;
	fs.writeFileSync(file, state.facades[name]);
}
fs.writeFileSync(stateFile, JSON.stringify(state));
`;

/** @type {import("./build.mjs").BuildStep} */
const PACKAGE_STEP = {
	name: "pkg",
	packageDir: "pkg",
	inputs: ["pkg/src", "pkg/package.json"],
	outputs: ["pkg/dist"],
	clean: true,
	state: { directory: "pkg/node_modules/.cache/split", file: "state.json" },
	scripts: [{ script: "compile", tsc: true }, { script: "split" }],
};

function write(root, relative, content) {
	mkdirSync(dirname(join(root, relative)), { recursive: true });
	writeFileSync(join(root, relative), content);
}

/** A checkout with the package's sources `sources` (file name to text), not built yet. */
function newCheckout(t, sources) {
	const root = mkdtempSync(join(tmpdir(), "atomic-build-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	write(root, "pkg/compile.mjs", COMPILE);
	write(root, "pkg/split.mjs", SPLIT);
	write(
		root,
		"pkg/package.json",
		JSON.stringify({ type: "module", scripts: { compile: "node compile.mjs", split: "node split.mjs" } }),
	);
	checkout(root, sources);
	return root;
}

/** A checkout with the package's sources `sources`, built once. */
function builtCheckout(t, sources) {
	const root = newCheckout(t, sources);
	run(root);
	return root;
}

/** Replaces the package's sources, as `git checkout` of another commit does; the build outputs stay. */
function checkout(root, sources) {
	rmSync(join(root, "pkg/src"), { recursive: true, force: true });
	for (const [name, text] of Object.entries(sources)) write(root, `pkg/src/${name}`, text);
}

/** Runs the build, returning the decisions it logged. */
function run(root, force = false) {
	const lines = [];
	const log = console.log;
	console.log = (...args) => lines.push(args.join(" "));
	try {
		build({ force, steps: [PACKAGE_STEP], root });
	} finally {
		console.log = log;
	}
	return lines.filter((line) => line.startsWith("[build]"));
}

/** The package's dist, file name to text. */
function dist(root) {
	const directory = join(root, "pkg/dist");
	return Object.fromEntries(readdirSync(directory).map((name) => [name, readFileSync(join(directory, name), "utf8")]));
}

/** What a build from an empty dist leaves for `sources`. */
const cleanDist = (sources) =>
	Object.fromEntries(
		Object.entries(sources).map(([name, text]) => [name.replace(/\.ts$/, ".js"), `facade of compiled ${text}`]),
	);

const COMMIT_A = { "a.ts": "a1", "b.ts": "b1" };
const COMMIT_B = { "a.ts": "a2", "c.ts": "c1" };

test("a fresh checkout builds, and a second build changes nothing", (t) => {
	const root = newCheckout(t, COMMIT_A);
	assert.deepEqual(run(root), ["[build] pkg: building (no stamp)"]);
	assert.deepEqual(dist(root), cleanDist(COMMIT_A));
	assert.deepEqual(run(root), ["[build] pkg: up to date"]);
	assert.deepEqual(dist(root), cleanDist(COMMIT_A));
});

test("a rebuild after an edit splits from the copies it kept, as a build from an empty dist would", (t) => {
	const root = builtCheckout(t, COMMIT_A);
	const edited = { ...COMMIT_A, "a.ts": "a2" };
	checkout(root, edited);
	assert.deepEqual(run(root), ["[build] pkg: building (inputs changed)"]);
	assert.deepEqual(dist(root), cleanDist(edited));
});

test("a build after checking out a commit that removed a source leaves nothing of that source", (t) => {
	const root = builtCheckout(t, COMMIT_A);
	checkout(root, COMMIT_B);
	assert.deepEqual(run(root), [
		"[build] pkg: building (pkg/src/b.ts was removed)",
		"[build] pkg: removing pkg/dist and pkg/node_modules/.cache/split to build from scratch",
	]);
	assert.deepEqual(dist(root), cleanDist(COMMIT_B));
});

test("a build after checking out another commit and running npm ci builds instead of refusing", (t) => {
	const root = builtCheckout(t, COMMIT_A);
	checkout(root, COMMIT_B);
	rmSync(join(root, "node_modules"), { recursive: true, force: true });
	rmSync(join(root, "pkg/node_modules"), { recursive: true, force: true });
	assert.deepEqual(run(root)[0], "[build] pkg: building (no stamp)");
	assert.deepEqual(dist(root), cleanDist(COMMIT_B));
});

test("a build whose split state is gone builds from scratch instead of refusing", (t) => {
	const root = builtCheckout(t, COMMIT_A);
	const edited = { ...COMMIT_A, "a.ts": "a2" };
	checkout(root, edited);
	rmSync(join(root, "pkg/node_modules"), { recursive: true, force: true });
	assert.deepEqual(
		run(root)[0],
		"[build] pkg: building (missing build state pkg/node_modules/.cache/split/state.json)",
	);
	assert.deepEqual(dist(root), cleanDist(edited));
});

test("--force builds from an empty dist", (t) => {
	const root = builtCheckout(t, COMMIT_A);
	write(root, "pkg/dist/left-by-hand.js", "stale");
	assert.deepEqual(run(root, true).slice(0, 2), [
		"[build] pkg: building (forced)",
		"[build] pkg: removing pkg/dist and pkg/node_modules/.cache/split to build from scratch",
	]);
	assert.deepEqual(dist(root), cleanDist(COMMIT_A));
});
