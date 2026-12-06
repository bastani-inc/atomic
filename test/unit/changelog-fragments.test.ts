import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "vitest";
import {
	addToUnreleased,
	checkFragments,
	collectFragments,
	FragmentError,
	packagesMissingFragments,
	parseFragment,
} from "../../scripts/changelog-fragments.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const changelog = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"### Fixed",
	"",
	"- Existing fix ([#1](https://example.test/1))",
	"",
	"## [0.10.31] - 2026-12-05",
	"",
	"### Fixed",
	"",
	"- Released fix",
	"",
].join("\n");

describe("changelog fragments", () => {
	test("reads sections and entries, joining continuation lines to their entry", () => {
		const fragment = parseFragment(
			"### Added\n\n- New flag `--x`\n  that does y ([#2](u))\n\n### Fixed\n\n- A fix ([#2](u))\n",
			"packages/coding-agent/changelog.d/x.md",
		);
		assert.deepEqual(
			[...fragment.sections],
			[
				["Added", ["- New flag `--x`\n  that does y ([#2](u))"]],
				["Fixed", ["- A fix ([#2](u))"]],
			],
		);
	});

	test("refuses a fragment that collect couldn't place, naming the file and line", () => {
		const path = "packages/coding-agent/changelog.d/x.md";
		const cases: ReadonlyArray<readonly [string, RegExp]> = [
			["### Misc\n\n- x\n", /x\.md:1: "### Misc" isn't a changelog section/u],
			["- x\n", /x\.md:1: text before the first "### <Section>" heading/u],
			["## [0.11.0]\n\n### Fixed\n\n- x\n", /x\.md:1: a fragment holds only/u],
			["### Fixed\n\n", /"### Fixed" has no "- " entries/u],
			["### Fixed\n\n- a\n\n### Fixed\n\n- b\n", /x\.md:5: "### Fixed" appears twice/u],
			["### Fixed\n\nloose text\n", /x\.md:3: a line that isn't part of a "- " entry/u],
			["", /no "### <Section>" heading with entries/u],
			["### Fixed\n\n- a\rb\n", /x\.md:3: a carriage return that doesn't end a line/u],
		];
		for (const [text, message] of cases) {
			assert.throws(
				() => parseFragment(text, path),
				(error: unknown) => error instanceof FragmentError && message.test(error.message),
			);
		}
	});

	test("appends to the matching subsection and adds a missing one in AGENTS.md order, leaving released sections as they were", () => {
		const fixed = parseFragment("### Fixed\n\n- Second fix ([#3](u))\n", "a.md");
		const breaking = parseFragment(
			"### Security\n\n- Safer ([#4](u))\n\n### Breaking Changes\n\n- Renamed ([#5](u))\n",
			"b.md",
		);
		const result = addToUnreleased(changelog, [fixed, breaking]);
		assert.equal(
			result,
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Breaking Changes",
				"",
				"- Renamed ([#5](u))",
				"",
				"### Fixed",
				"",
				"- Existing fix ([#1](https://example.test/1))",
				"- Second fix ([#3](u))",
				"",
				"### Security",
				"",
				"- Safer ([#4](u))",
				"",
				"## [0.10.31] - 2026-12-05",
				"",
				"### Fixed",
				"",
				"- Released fix",
				"",
			].join("\n"),
		);
	});

	test("keeps a changelog's CRLF line ends, also inside a multi-line entry", () => {
		const crlf = (text: string) => text.replace(/\n/gu, "\r\n");
		const fragment = parseFragment("### Fixed\r\n\r\n- Second fix\r\n  over two lines\r\n", "a.md");
		assert.equal(
			addToUnreleased(crlf(changelog), [fragment]),
			crlf(
				changelog.replace(
					"- Existing fix ([#1](https://example.test/1))\n",
					"- Existing fix ([#1](https://example.test/1))\n- Second fix\n  over two lines\n",
				),
			),
		);
	});

	test("refuses a changelog that mixes CRLF and LF line ends, and collect then writes nothing", () => {
		const fragment = parseFragment("### Fixed\n\n- New fix\n", "a.md");
		const mixed = changelog.replace(/\n/gu, "\r\n").replace("\r\n## [0.10.31]", "\n## [0.10.31]");
		assert.throws(
			() => addToUnreleased(mixed, [fragment]),
			(error: unknown) => error instanceof FragmentError && /mixes CRLF and LF line ends/u.test(error.message),
		);
		assert.throws(
			() => addToUnreleased("## [Unreleased]\r\n\rx\r\n", [fragment]),
			/carriage return that doesn't end a line/u,
		);
		const root = mkdtempSync(join(tmpdir(), "atomic-changelog-fragments-"));
		try {
			mkdirSync(join(root, "packages", "demo", "changelog.d"), { recursive: true });
			writeFileSync(join(root, "packages", "demo", "CHANGELOG.md"), mixed);
			writeFileSync(join(root, "packages", "demo", "changelog.d", "a.md"), "### Fixed\n\n- New fix\n");
			assert.match(
				checkFragments(root).problems.join("\n"),
				/packages\/demo\/CHANGELOG\.md: the changelog mixes CRLF and LF/u,
			);
			assert.throws(() => collectFragments(root), FragmentError);
			assert.equal(readFileSync(join(root, "packages", "demo", "CHANGELOG.md"), "utf8"), mixed);
			assert.ok(existsSync(join(root, "packages", "demo", "changelog.d", "a.md")));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an entry that only starts like an existing multi-line entry is still added", () => {
		const existing = changelog.replace(
			"- Existing fix ([#1](https://example.test/1))\n",
			"- Repair startup\n  on Windows.\n",
		);
		const result = addToUnreleased(existing, [parseFragment("### Fixed\n\n- Repair startup\n", "a.md")]);
		assert.match(result, /### Fixed\n\n- Repair startup\n {2}on Windows\.\n- Repair startup\n\n## \[0\.10\.31\]/u);
	});

	test("adding the same fragment twice adds its entries once", () => {
		const fragment = parseFragment(
			"### Fixed\n\n- Second fix\n  over two lines\n\n### Added\n\n- A ([#6](u))\n",
			"a.md",
		);
		const once = addToUnreleased(changelog, [fragment]);
		assert.equal(addToUnreleased(once, [fragment]), once);
	});

	test("a collect interrupted between writing a changelog and deleting its fragments finishes on the next run without repeating an entry", () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-changelog-fragments-"));
		try {
			for (const name of ["a-first", "b-second"]) {
				mkdirSync(join(root, "packages", name, "changelog.d"), { recursive: true });
				writeFileSync(join(root, "packages", name, "changelog.d", "x.md"), `### Fixed\n\n- From ${name}\n`);
			}
			// The state a failed or interrupted run leaves: a-first's changelog already has its entry, its fragment is
			// still there, and b-second wasn't reached.
			const first = parseFragment("### Fixed\n\n- From a-first\n", "x.md");
			writeFileSync(join(root, "packages", "a-first", "CHANGELOG.md"), addToUnreleased(changelog, [first]));
			writeFileSync(join(root, "packages", "b-second", "CHANGELOG.md"), changelog);

			assert.deepEqual(checkFragments(root).problems, []);
			assert.deepEqual(collectFragments(root), [
				"packages/a-first/changelog.d/x.md",
				"packages/b-second/changelog.d/x.md",
			]);
			for (const name of ["a-first", "b-second"]) {
				const text = readFileSync(join(root, "packages", name, "CHANGELOG.md"), "utf8");
				assert.equal(text.split(`- From ${name}\n`).length - 1, 1, name);
				assert.equal(existsSync(join(root, "packages", name, "changelog.d", "x.md")), false, name);
			}
			assert.deepEqual(collectFragments(root), []);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a collect whose rename over one package's changelog fails finishes the earlier ones, leaves that one as it was, and finishes on the next run", () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-changelog-fragments-"));
		try {
			for (const name of ["a-first", "b-second"]) {
				mkdirSync(join(root, "packages", name, "changelog.d"), { recursive: true });
				writeFileSync(join(root, "packages", name, "CHANGELOG.md"), changelog);
				writeFileSync(join(root, "packages", name, "changelog.d", "x.md"), `### Fixed\n\n- From ${name}\n`);
			}
			// As when an editor or antivirus holds b-second's changelog open: replacing it fails once.
			let failed = false;
			const files = {
				writeFile: (path: string, text: string) => writeFileSync(path, text),
				rename: (from: string, to: string) => {
					if (!failed && to.includes("b-second")) {
						failed = true;
						throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}' -> '${to}'`), {
							code: "EBUSY",
						});
					}
					renameSync(from, to);
				},
			};
			assert.throws(() => collectFragments(root, files), /EBUSY/u);
			assert.equal(existsSync(join(root, "packages", "a-first", "changelog.d", "x.md")), false);
			assert.match(readFileSync(join(root, "packages", "a-first", "CHANGELOG.md"), "utf8"), /- From a-first\n/u);
			assert.equal(readFileSync(join(root, "packages", "b-second", "CHANGELOG.md"), "utf8"), changelog);
			assert.ok(existsSync(join(root, "packages", "b-second", "changelog.d", "x.md")));
			assert.deepEqual(readdirSync(join(root, "packages", "b-second")).sort(), ["CHANGELOG.md", "changelog.d"]);

			assert.deepEqual(collectFragments(root, files), ["packages/b-second/changelog.d/x.md"]);
			for (const name of ["a-first", "b-second"]) {
				const text = readFileSync(join(root, "packages", name, "CHANGELOG.md"), "utf8");
				assert.equal(text.split(`- From ${name}\n`).length - 1, 1, name);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	// Permissions don't stop root, and Windows ignores a folder's read-only mode.
	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a collect that fails to write one package's changelog finishes the earlier ones, and running it again finishes the rest",
		() => {
			const root = mkdtempSync(join(tmpdir(), "atomic-changelog-fragments-"));
			const locked = join(root, "packages", "b-second");
			try {
				for (const name of ["a-first", "b-second"]) {
					mkdirSync(join(root, "packages", name, "changelog.d"), { recursive: true });
					writeFileSync(join(root, "packages", name, "CHANGELOG.md"), changelog);
					writeFileSync(join(root, "packages", name, "changelog.d", "x.md"), `### Fixed\n\n- From ${name}\n`);
				}
				chmodSync(locked, 0o555);
				assert.throws(() => collectFragments(root), /EACCES|EPERM/u);
				chmodSync(locked, 0o755);
				assert.equal(existsSync(join(root, "packages", "a-first", "changelog.d", "x.md")), false);
				assert.equal(readFileSync(join(locked, "CHANGELOG.md"), "utf8"), changelog);

				assert.deepEqual(collectFragments(root), ["packages/b-second/changelog.d/x.md"]);
				for (const name of ["a-first", "b-second"]) {
					const text = readFileSync(join(root, "packages", name, "CHANGELOG.md"), "utf8");
					assert.equal(text.split(`- From ${name}\n`).length - 1, 1, name);
				}
			} finally {
				chmodSync(locked, 0o755);
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	test("fills an empty Unreleased section", () => {
		const empty = "# Changelog\n\n## [Unreleased]\n\n## [0.10.31] - 2026-12-05\n\n### Fixed\n\n- Released fix\n";
		assert.equal(
			addToUnreleased(empty, [parseFragment("### Added\n\n- A ([#6](u))\n", "a.md")]),
			"# Changelog\n\n## [Unreleased]\n\n### Added\n\n- A ([#6](u))\n\n## [0.10.31] - 2026-12-05\n\n### Fixed\n\n- Released fix\n",
		);
	});

	test("keeps every released section of the real changelogs byte for byte", () => {
		const fragment = parseFragment("### Fixed\n\n- A fix ([#7](u))\n", "a.md");
		for (const name of ["coding-agent", "subagents", "natives", "intercom"]) {
			const text = readFileSync(join(repoRoot, "packages", name, "CHANGELOG.md"), "utf8");
			const result = addToUnreleased(text, [fragment]);
			const released = (value: string) => value.slice(value.indexOf("\n## [", value.indexOf("## [Unreleased]") + 1));
			assert.equal(released(result), released(text), name);
			assert.ok(result.includes("- A fix ([#7](u))"), name);
		}
	});

	test("collect moves each package's fragments into its changelog in file-name order and deletes them", () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-changelog-fragments-"));
		try {
			mkdirSync(join(root, "packages", "demo", "changelog.d"), { recursive: true });
			writeFileSync(join(root, "packages", "demo", "CHANGELOG.md"), changelog);
			writeFileSync(join(root, "packages", "demo", "changelog.d", "b.md"), "### Fixed\n\n- From b\n");
			writeFileSync(join(root, "packages", "demo", "changelog.d", "a.md"), "### Fixed\n\n- From a\n");
			assert.deepEqual(collectFragments(root), ["packages/demo/changelog.d/a.md", "packages/demo/changelog.d/b.md"]);
			assert.match(
				readFileSync(join(root, "packages", "demo", "CHANGELOG.md"), "utf8"),
				/- Existing fix .*\n- From a\n- From b\n/u,
			);
			assert.equal(existsSync(join(root, "packages", "demo", "changelog.d", "a.md")), false);
			assert.deepEqual(collectFragments(root), []);

			mkdirSync(join(root, "packages", "orphan", "changelog.d"), { recursive: true });
			writeFileSync(join(root, "packages", "orphan", "changelog.d", "x.md"), "### Fixed\n\n- x\n");
			assert.match(checkFragments(root).problems.join("\n"), /packages\/orphan has no CHANGELOG\.md/u);
			assert.throws(() => collectFragments(root), FragmentError);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("check and collect refuse a changelog without an Unreleased section, and collect then writes nothing", () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-changelog-fragments-"));
		try {
			for (const name of ["a-first", "b-second"])
				mkdirSync(join(root, "packages", name, "changelog.d"), { recursive: true });
			writeFileSync(join(root, "packages", "a-first", "CHANGELOG.md"), changelog);
			writeFileSync(join(root, "packages", "a-first", "changelog.d", "x.md"), "### Fixed\n\n- From a\n");
			const noUnreleased = "# Changelog\n\n## [0.10.31] - 2026-12-05\n\n### Fixed\n\n- Released fix\n";
			writeFileSync(join(root, "packages", "b-second", "CHANGELOG.md"), noUnreleased);
			writeFileSync(join(root, "packages", "b-second", "changelog.d", "y.md"), "### Fixed\n\n- From b\n");

			assert.deepEqual(checkFragments(root).problems, [
				'packages/b-second/CHANGELOG.md: the changelog has no "## [Unreleased]" heading.',
			]);
			assert.throws(() => collectFragments(root), FragmentError);
			assert.equal(readFileSync(join(root, "packages", "a-first", "CHANGELOG.md"), "utf8"), changelog);
			assert.equal(readFileSync(join(root, "packages", "b-second", "CHANGELOG.md"), "utf8"), noUnreleased);
			assert.ok(existsSync(join(root, "packages", "a-first", "changelog.d", "x.md")));
			assert.ok(existsSync(join(root, "packages", "b-second", "changelog.d", "y.md")));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("the repository's own fragments can be collected", () => {
		assert.deepEqual(checkFragments(repoRoot).problems, []);
	});

	test("reminds about a package whose src changed without a fragment or changelog edit", () => {
		assert.deepEqual(
			packagesMissingFragments([
				"packages/coding-agent/src/main.ts",
				"packages/subagents/src/a.ts",
				"packages/subagents/changelog.d/a.md",
				"packages/natives/src/b.ts",
				"packages/natives/CHANGELOG.md",
				"packages/tui/test/c.test.ts",
				"scripts/x.ts",
			]),
			["coding-agent"],
		);
	});
});
