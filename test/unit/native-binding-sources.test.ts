import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { nativeSourcesDigest } from "../../packages/natives/scripts/binding-record.ts";
import { inspectLoadedBinding, otherSourcesMessage, recordedSources } from "../global-setup-natives.ts";
import { removeTempDirectory } from "../helpers/runtime.js";

const NAME = "atomic_natives.linux-x64-gnu.node";
const CONTENT = "compiled-native-addon-bytes";
const CONTENT_SHA = createHash("sha256").update(CONTENT).digest("hex");
const THESE = "a".repeat(64);
const REPO_ROOT = join(import.meta.dirname, "..", "..");
const NATIVE_ENTRY = join(REPO_ROOT, "packages", "natives", "native", "index.js");

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

function nodeRequireOption(file: string): string {
	const escaped = file.replaceAll("\\", "/").replaceAll('"', '\\"');
	return `--require="${escaped}"`;
}

function makeBinding(record?: string, bytes = CONTENT): string {
	const directory = mkdtempSync(join(tmpdir(), "atomic-native-sources-"));
	directories.push(directory);
	const bindingPath = join(directory, NAME);
	writeFileSync(bindingPath, bytes);
	if (record !== undefined) writeFileSync(`${bindingPath}.build.json`, record);
	return bindingPath;
}

const recordOf = (overrides: Record<string, unknown> = {}) =>
	JSON.stringify({ binding: NAME, sha256: CONTENT_SHA, sources: THESE, ...overrides });

describe("the native binding freshness check", () => {
	test("stops the run when the build record proves this binary came from other sources, naming the rebuild command", () => {
		const bindingPath = makeBinding(recordOf({ sources: "b".repeat(64) }));
		assert.equal(
			recordedSources(bindingPath, () => THESE),
			"others",
		);
		assert.equal(
			otherSourcesMessage(NAME),
			"The native addon atomic_natives.linux-x64-gnu.node was built from other sources than this checkout's, so the tests would run old native code. Rebuild it, then run the tests again: npm run build --workspace=@bastani/atomic-natives",
		);
	});

	test("proceeds when the build record matches both the binary bytes and this checkout's sources", () => {
		const bindingPath = makeBinding(recordOf());
		assert.equal(
			recordedSources(bindingPath, () => THESE),
			"these",
		);
	});

	test("falls back to unknown without hashing sources when the record is absent, corrupt, malformed, for another binding, or mismatched against the binary", () => {
		let digests = 0;
		const digest = () => {
			digests += 1;
			return THESE;
		};
		const cases: readonly [string, string | undefined, string?][] = [
			["missing record", undefined],
			["malformed json", "{ not json"],
			["non-string sources", recordOf({ sources: 7 })],
			["empty sources", recordOf({ sources: "" })],
			["truncated sources", recordOf({ sources: "a".repeat(63) })],
			["non-hex sources", recordOf({ sources: "g".repeat(64) })],
			["uppercase sources", recordOf({ sources: "A".repeat(64) })],
			["missing sources", JSON.stringify({ binding: NAME, sha256: CONTENT_SHA })],
			["empty sha256", recordOf({ sha256: "" })],
			["missing sha256", JSON.stringify({ binding: NAME, sources: THESE })],
			["wrong binding name", recordOf({ binding: "atomic_natives.darwin-arm64.node" })],
			["replaced binary bytes", recordOf(), "different-binary-bytes"],
		];
		for (const [label, record, bytes] of cases) {
			const bindingPath = makeBinding(record, bytes);
			assert.equal(recordedSources(bindingPath, digest), "unknown", label);
		}
		assert.equal(digests, 0, "sources are hashed only once a valid record matches the binary");
	});

	test("nativeSourcesDigest normalizes CRLF and LF to the same digest", () => {
		const lfRoot = mkdtempSync(join(tmpdir(), "atomic-native-digest-lf-"));
		const crlfRoot = mkdtempSync(join(tmpdir(), "atomic-native-digest-crlf-"));
		directories.push(lfRoot, crlfRoot);
		for (const [root, eol] of [
			[lfRoot, "\n"],
			[crlfRoot, "\r\n"],
		] as const) {
			mkdirSync(join(root, "crates", "demo"), { recursive: true });
			writeFileSync(join(root, "Cargo.toml"), `[workspace]${eol}members = ["crates/demo"]${eol}`);
			writeFileSync(join(root, "crates", "demo", "lib.rs"), `pub fn x() -> u32 {${eol}    1${eol}}${eol}`);
		}
		assert.equal(nativeSourcesDigest(lfRoot), nativeSourcesDigest(crlfRoot));
		assert.match(nativeSourcesDigest(lfRoot), /^[0-9a-f]{64}$/u);
	});

	test("inspectLoadedBinding ignores a preloaded same-named addon and noisy preload stdout", () => {
		const baseline = inspectLoadedBinding(NATIVE_ENTRY);
		assert.equal(baseline.status, "loaded");
		assert.ok(baseline.path !== null, "the checkout addon path was identified");
		assert.deepEqual(baseline.missing, []);

		const scratch = mkdtempSync(join(tmpdir(), "atomic-native-preload-"));
		directories.push(scratch);

		// 1. Preload a same-named copy of the addon with a stale build record beside it via NODE_OPTIONS.
		const preloadedAddon = join(scratch, basename(baseline.path));
		copyFileSync(baseline.path, preloadedAddon);
		writeFileSync(
			`${preloadedAddon}.build.json`,
			JSON.stringify({
				binding: basename(preloadedAddon),
				sha256: createHash("sha256").update(Buffer.from("stale")).digest("hex"),
				sources: "0".repeat(64),
			}),
		);
		const withAddonPreload = inspectLoadedBinding(NATIVE_ENTRY, {
			...process.env,
			NODE_OPTIONS: nodeRequireOption(preloadedAddon),
		});
		assert.equal(withAddonPreload.status, "loaded");
		assert.equal(
			withAddonPreload.path === null ? null : realpathSync(withAddonPreload.path),
			realpathSync(baseline.path),
		);
		assert.deepEqual(withAddonPreload.missing, []);

		// 2. Preload an instrumentation script that writes noisy stdout without a trailing newline.
		const noisyPreload = join(scratch, "noisy-preload.cjs");
		writeFileSync(noisyPreload, 'process.stdout.write("preload banner without newline");\n');
		const withStdoutNoise = inspectLoadedBinding(NATIVE_ENTRY, {
			...process.env,
			NODE_OPTIONS: nodeRequireOption(noisyPreload),
		});
		assert.equal(withStdoutNoise.status, "loaded");
		assert.equal(
			withStdoutNoise.path === null ? null : realpathSync(withStdoutNoise.path),
			realpathSync(baseline.path),
		);
		assert.deepEqual(withStdoutNoise.missing, []);

		// 3. A custom-named .node override loaded by an entrypoint is still identified by its returned binding.
		const customAddon = join(scratch, "custom_override_addon.node");
		copyFileSync(baseline.path, customAddon);
		const customEntry = join(scratch, "entry.js");
		writeFileSync(customEntry, `module.exports = require(${JSON.stringify(customAddon)});\n`);
		const withCustomBasename = inspectLoadedBinding(customEntry);
		assert.equal(withCustomBasename.status, "loaded");
		assert.equal(
			withCustomBasename.path === null ? null : realpathSync(withCustomBasename.path),
			realpathSync(customAddon),
		);

		// 4. Two descendant addons sharing a primitive tag (like __napiBindingTarget: "native") still resolve to the
		// second addon when its exports object is the one returned (exact identity, and copying wrapper without primitives).
		const altAddon = join(scratch, "alt_addon.node");
		const chosenAddon = join(scratch, "chosen_addon.node");
		copyFileSync(baseline.path, altAddon);
		copyFileSync(baseline.path, chosenAddon);
		const taggedWrapper = join(scratch, "tagged-wrapper.js");
		writeFileSync(
			taggedWrapper,
			[
				`const alt = require(${JSON.stringify(altAddon)});`,
				'alt.__napiBindingTarget = "native";',
				`const chosen = require(${JSON.stringify(chosenAddon)});`,
				'chosen.__napiBindingTarget = "native";',
				"module.exports = chosen;",
			].join("\n"),
		);
		const withTwoDescendants = inspectLoadedBinding(taggedWrapper);
		assert.equal(withTwoDescendants.status, "loaded");
		assert.equal(
			withTwoDescendants.path === null ? null : realpathSync(withTwoDescendants.path),
			realpathSync(chosenAddon),
		);

		const copyingWrapper = join(scratch, "copying-wrapper.js");
		writeFileSync(
			copyingWrapper,
			[
				`const alt = require(${JSON.stringify(altAddon)});`,
				'alt.__napiBindingTarget = "native";',
				`const chosen = require(${JSON.stringify(chosenAddon)});`,
				'chosen.__napiBindingTarget = "native";',
				"module.exports = { ...chosen };",
			].join("\n"),
		);
		const withCopyingWrapper = inspectLoadedBinding(copyingWrapper);
		assert.equal(withCopyingWrapper.status, "loaded");
		assert.equal(
			withCopyingWrapper.path === null ? null : realpathSync(withCopyingWrapper.path),
			realpathSync(chosenAddon),
		);

		const primitiveOnlyWrapper = join(scratch, "primitive-only-wrapper.js");
		writeFileSync(
			primitiveOnlyWrapper,
			[
				`const alt = require(${JSON.stringify(altAddon)});`,
				'alt.__napiBindingTarget = "native";',
				`const chosen = require(${JSON.stringify(chosenAddon)});`,
				'chosen.__napiBindingTarget = "native";',
				'module.exports = { __napiBindingTarget: "native" };',
			].join("\n"),
		);
		const withPrimitiveOnly = inspectLoadedBinding(primitiveOnlyWrapper);
		assert.equal(withPrimitiveOnly.status, "loaded");
		assert.equal(withPrimitiveOnly.path, null);
	});
});
