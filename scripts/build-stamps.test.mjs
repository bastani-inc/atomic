// Covers when an incremental `npm run build` step reruns: input hashing, output fingerprints and the stamp decision.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUILD_STEPS, MODEL_CATALOG_MAX_AGE_MS, shouldForce, stepInputs } from "./build.mjs";
import { decideStep, fingerprintOutputs, hashInputs, listInputFiles, readStamp, writeStamp } from "./build-stamps.mjs";

function workspace(t) {
	const directory = mkdtempSync(join(tmpdir(), "atomic-build-stamps-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function write(root, relative, content) {
	mkdirSync(dirname(join(root, relative)), { recursive: true });
	writeFileSync(join(root, relative), content);
}

/** A built step: stamp recorded from the current inputs and outputs. */
function builtStep(root, inputs, outputs) {
	const inputHash = hashInputs(root, inputs);
	return {
		inputHash,
		stamp: {
			version: 2,
			inputHash,
			inputFiles: listInputFiles(root, inputs),
			outputHash: fingerprintOutputs(root, outputs).hash,
			builtAt: Date.now(),
		},
	};
}

function decide(root, inputs, outputs, stamp, force = false, missingState = undefined) {
	return decideStep({
		force,
		stamp,
		inputHash: hashInputs(root, inputs),
		inputFiles: listInputFiles(root, inputs),
		outputs: fingerprintOutputs(root, outputs),
		missingState,
	});
}

test("an unchanged step is up to date and keeps incremental state", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	write(root, "dist/a.js", "a");
	const { stamp } = builtStep(root, ["src"], ["dist"]);
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), { reason: undefined, incremental: true });
});

test("editing or adding an input file reruns the step incrementally", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	write(root, "dist/a.js", "a");
	const { stamp } = builtStep(root, ["src"], ["dist"]);

	write(root, "src/a.ts", "changed");
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), { reason: "inputs changed", incremental: true });
	write(root, "src/a.ts", "a");
	write(root, "src/nested/b.ts", "b");
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), { reason: "inputs changed", incremental: true });
});

test("removing an input file the last build read reruns the step from scratch, also when another file takes its place", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	write(root, "src/old.ts", "old");
	write(root, "dist/a.js", "a");
	const { stamp } = builtStep(root, ["src"], ["dist"]);

	rmSync(join(root, "src/old.ts"));
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), { reason: "src/old.ts was removed", incremental: false });
	// A rename, as a checkout of another commit makes: the compiled file of src/old.ts would stay in dist.
	write(root, "src/new.ts", "old");
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), { reason: "src/old.ts was removed", incremental: false });
});

test("missing incremental state of a step's tools reruns it from scratch", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	write(root, "dist/a.js", "a");
	const { stamp } = builtStep(root, ["src"], ["dist"]);
	const state = "pkg/node_modules/.cache/split/state.json";
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp, false, state), {
		reason: `missing build state ${state}`,
		incremental: false,
	});
});

test("input hashes follow content, not modification times", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	const before = hashInputs(root, ["src"]);
	utimesSync(join(root, "src/a.ts"), new Date(0), new Date(0));
	assert.equal(hashInputs(root, ["src"]), before);
});

test("a missing input path is hashed, so creating it reruns the step", (t) => {
	const root = workspace(t);
	const before = hashInputs(root, ["Cargo.lock"]);
	write(root, "Cargo.lock", "");
	assert.notEqual(hashInputs(root, ["Cargo.lock"]), before);
});

test("dependency and build-output directories and excluded files are not inputs", (t) => {
	const root = workspace(t);
	write(root, "pkg/src/a.ts", "a");
	const before = hashInputs(root, [{ path: "pkg", exclude: (relative) => relative.endsWith(".generated.ts") }]);
	write(root, "pkg/node_modules/dep/index.js", "dep");
	write(root, "pkg/dist/a.js", "a");
	write(root, "pkg/target/release/lib.so", "lib");
	write(root, "pkg/src/models.generated.ts", "generated");
	assert.equal(hashInputs(root, [{ path: "pkg", exclude: (relative) => relative.endsWith(".generated.ts") }]), before);
});

test("a toolchain, environment or upstream key change reruns the step", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	const base = hashInputs(root, ["src"], { "toolchain:rustc": "1.99.1", "env:RUSTFLAGS": undefined });
	assert.notEqual(hashInputs(root, ["src"], { "toolchain:rustc": "1.99.2", "env:RUSTFLAGS": undefined }), base);
	assert.notEqual(hashInputs(root, ["src"], { "toolchain:rustc": "1.99.1", "env:RUSTFLAGS": "-C opt-level=1" }), base);
	assert.equal(hashInputs(root, ["src"], { "env:RUSTFLAGS": undefined, "toolchain:rustc": "1.99.1" }), base);
});

test("a deleted, rewritten or added output reruns the step from scratch", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	write(root, "dist/a.js", "a");
	write(root, "dist/b.js", "b");
	const { stamp } = builtStep(root, ["src"], ["dist"]);
	const changed = { reason: "outputs changed since the last build", incremental: false };

	rmSync(join(root, "dist/b.js"));
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), changed);
	write(root, "dist/b.js", "b");
	write(root, "dist/extra.js", "extra");
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), changed);
});

test("outputs are compared by content: a same-size file with the old modification time still reruns the step", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	write(root, "dist/a.js", "compiled from one commit");
	const builtAt = new Date("2026-01-01T00:00:00Z");
	utimesSync(join(root, "dist/a.js"), builtAt, builtAt);
	const { stamp } = builtStep(root, ["src"], ["dist"]);

	// What `cp -p`, tar or rsync -t leave: another build's file, same size, same time.
	write(root, "dist/a.js", "compiled from other commit");
	utimesSync(join(root, "dist/a.js"), builtAt, builtAt);
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), {
		reason: "outputs changed since the last build",
		incremental: false,
	});
	// The same bytes written again, with a new time, are the same output.
	write(root, "dist/a.js", "compiled from one commit");
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), { reason: undefined, incremental: true });
});

test("a missing or empty output directory reruns the step from scratch", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	write(root, "dist/a.js", "a");
	const { stamp } = builtStep(root, ["src"], ["dist"]);
	rmSync(join(root, "dist/a.js"));
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), { reason: "missing output dist", incremental: false });
	rmSync(join(root, "dist"), { recursive: true });
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp), { reason: "missing output dist", incremental: false });
});

test("a missing, unreadable or older stamp reruns the step from scratch, and force always does", (t) => {
	const root = workspace(t);
	write(root, "src/a.ts", "a");
	write(root, "dist/a.js", "a");
	const stampPath = join(root, "cache/step.stamp.json");
	assert.equal(readStamp(stampPath), undefined);
	assert.deepEqual(decide(root, ["src"], ["dist"], undefined), { reason: "no stamp", incremental: false });

	write(root, "cache/step.stamp.json", "{not json");
	assert.equal(readStamp(stampPath), undefined);
	write(root, "cache/step.stamp.json", JSON.stringify({ version: 1, inputHash: "x", outputHash: "y", builtAt: 0 }));
	assert.equal(readStamp(stampPath), undefined, "a stamp whose outputs were fingerprinted by modification time");

	const { stamp } = builtStep(root, ["src"], ["dist"]);
	const { version: _, ...fields } = stamp;
	writeStamp(stampPath, fields);
	assert.deepEqual(readStamp(stampPath), stamp);
	assert.deepEqual(decide(root, ["src"], ["dist"], stamp, true), { reason: "forced", incremental: false });
});

test("a fetched snapshot is reused within its maximum age and refreshed once it is older", (t) => {
	const root = workspace(t);
	write(root, "scripts/generate.ts", "generator");
	write(root, "data/catalog.json", "{}");
	const { inputHash, stamp } = builtStep(root, ["scripts"], ["data"]);
	const outputs = fingerprintOutputs(root, ["data"]);
	const { inputFiles } = stamp;
	const maxAgeMs = MODEL_CATALOG_MAX_AGE_MS;
	const at = (ageMs) =>
		decideStep({ force: false, stamp, inputHash, inputFiles, outputs, maxAgeMs, now: stamp.builtAt + ageMs });

	assert.deepEqual(at(maxAgeMs), { reason: undefined, incremental: true });
	assert.deepEqual(at(maxAgeMs + 1), { reason: "older than 24 h", incremental: true, stale: true });
	assert.equal(at(-1).stale, true, "a stamp dated in the future, after the clock moved back, is stale");
	const { builtAt: _, ...withoutTime } = stamp;
	assert.equal(decideStep({ force: false, stamp: withoutTime, inputHash, inputFiles, outputs, maxAgeMs }).stale, true);
	assert.equal(
		decideStep({ force: false, stamp, inputHash, inputFiles, outputs, now: stamp.builtAt + 365 * maxAgeMs }).reason,
		undefined,
	);
});

test("--force, ATOMIC_BUILD_FORCE and CI force a full build", () => {
	assert.equal(shouldForce([], {}), false);
	assert.equal(shouldForce(["--force"], {}), true);
	assert.equal(shouldForce([], { ATOMIC_BUILD_FORCE: "1" }), true);
	assert.equal(shouldForce([], { ATOMIC_BUILD_FORCE: "0" }), false);
	assert.equal(shouldForce([], { CI: "true" }), true);
	assert.equal(shouldForce([], { CI: "false" }), false);
	assert.equal(shouldForce([], { CI: "" }), false);
});

/** @param {import("./build.mjs").BuildStep} step */
const inputPaths = (step) => stepInputs(step).map((input) => (typeof input === "string" ? input : input.path));

test("every step hashes the tsconfig and bunfig files its compilers and bundlers read", () => {
	for (const file of ["tsconfig.json", "tsconfig.base.json", "bunfig.toml"]) {
		for (const step of BUILD_STEPS) assert.ok(inputPaths(step).includes(file), `${step.name} hashes ${file}`);
	}
	const ai = BUILD_STEPS.find((step) => step.name === "ai");
	for (const file of ["tsconfig.json", "tsconfig.base.json", "tsconfig.build.json"]) {
		assert.ok(ai && inputPaths(ai).includes(`packages/ai/${file}`), `ai hashes packages/ai/${file}`);
	}
	const atomic = BUILD_STEPS.find((step) => step.name === "atomic");
	assert.ok(atomic && inputPaths(atomic).includes("packages/coding-agent/tsconfig.build.json"));
	assert.ok(atomic && inputPaths(atomic).includes("packages/coding-agent/in-place-update"));
});

test("each package builds after the forked packages and native step whose outputs it consumes", () => {
	const names = BUILD_STEPS.map((step) => step.name);
	assert.deepEqual(names, ["schema", "telemetry", "ai-models", "ai", "tui", "agent", "codemode", "natives", "atomic"]);
	for (const step of BUILD_STEPS) {
		for (const upstream of step.after ?? []) {
			assert.ok(names.indexOf(upstream) < names.indexOf(step.name), `${step.name} builds after ${upstream}`);
		}
	}
	assert.deepEqual(BUILD_STEPS.find((step) => step.name === "ai")?.after, ["schema", "telemetry"]);
	assert.deepEqual(BUILD_STEPS.find((step) => step.name === "agent")?.after, ["ai", "schema"]);
	const atomic = BUILD_STEPS.find((step) => step.name === "atomic");
	assert.deepEqual(atomic?.after, ["ai", "tui", "agent", "codemode", "natives"]);
});

test("the packages Atomic depends on are refreshed through a staging directory, never compiled into their dist in place", () => {
	const root = fileURLToPath(new URL("..", import.meta.url));
	const readManifest = (/** @type {string} */ packageDir) =>
		JSON.parse(readFileSync(join(root, packageDir, "package.json"), "utf8"));
	const manifests = new Map(BUILD_STEPS.map((step) => [step.packageDir, readManifest(step.packageDir)]));
	/** Atomic's dependencies, with theirs among the packages the build compiles. */
	const dependencies = new Set(Object.keys(readManifest("packages/coding-agent").dependencies ?? {}));
	for (const name of dependencies) {
		const manifest = [...manifests.values()].find((candidate) => candidate.name === name);
		for (const dependency of Object.keys(manifest?.dependencies ?? {})) dependencies.add(dependency);
	}
	const staged = BUILD_STEPS.filter(
		(step) =>
			step.outputs.includes(`${step.packageDir}/dist`) && dependencies.has(manifests.get(step.packageDir).name),
	);
	assert.deepEqual(
		staged.map((step) => step.name),
		["schema", "telemetry", "ai", "tui", "agent", "codemode"],
	);
	for (const step of staged) {
		assert.equal(step.staged, true, `${step.name} moves only changed files into its dist`);
		assert.deepEqual(
			step.scripts.filter((script) => script.tsc),
			[],
			`${step.name} runs no compiler into its dist`,
		);
		assert.ok(inputPaths(step).includes("scripts/refresh-package-dist.mjs"), `${step.name} hashes the refresh`);
		// The refresh bundles a package that ships bundled from its staged files; a bundle step script would bundle the
		// dist the refresh then overwrites with the compiler's files.
		assert.deepEqual(
			step.scripts.filter((script) => script.script === "build:bundle"),
			[],
			`${step.name} bundles inside the refresh`,
		);
		if (manifests.get(step.packageDir).scripts?.["build:bundle"] !== undefined) {
			assert.ok(inputPaths(step).includes("scripts/bundle-package-dist.mjs"), `${step.name} hashes the bundler`);
		}
	}
	// The packages Atomic loads from a few shared files each.
	assert.deepEqual(
		staged
			.filter((step) => manifests.get(step.packageDir).scripts?.["build:bundle"] !== undefined)
			.map((step) => step.name),
		["schema", "telemetry", "ai", "tui", "agent"],
	);
});

test("input hashing hashes symlinks by target without following them, with and without O_NOFOLLOW", {
	skip: process.platform === "win32",
}, (t) => {
	const root = workspace(t);
	const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
	write(root, "target.txt", "v1");
	mkdirSync(join(root, "src"), { recursive: true });
	symlinkSync("../target.txt", join(root, "src/valid-link"));
	symlinkSync("../missing.txt", join(root, "src/dangling-link"));
	try {
		const nativeHash = hashInputs(root, ["src"]);
		write(root, "target.txt", "v2-different-content");
		assert.equal(
			hashInputs(root, ["src"]),
			nativeHash,
			"changing symlink target content must not change symlink hash",
		);

		Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
		assert.equal(hashInputs(root, ["src"]), nativeHash, "non-O_NOFOLLOW fallback must match native symlink hash");
	} finally {
		Object.defineProperty(process, "platform", platformDescriptor);
	}
});
