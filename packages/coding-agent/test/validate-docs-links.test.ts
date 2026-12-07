import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import { validateDocsLinks } from "../scripts/validate-docs-links.ts";

const tempDirs: string[] = [];

function createFixture(files: Record<string, string>): { repoRoot: string; docsDir: string } {
	const repoRoot = mkdtempSync(path.join(tmpdir(), "atomic-docs-links-"));
	tempDirs.push(repoRoot);
	const docsDir = path.join(repoRoot, "packages/coding-agent/docs");
	for (const [relativePath, content] of Object.entries(files)) {
		const fullPath = path.join(docsDir, relativePath);
		mkdirSync(path.dirname(fullPath), { recursive: true });
		writeFileSync(fullPath, content, "utf8");
	}
	return { repoRoot, docsDir };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("validate-docs-links", () => {
	it("passes when nav, links, and redirects (including heading, custom, HTML id, trailing slash, nested index, and wildcard) resolve", () => {
		const { repoRoot, docsDir } = createFixture({
			"docs.json": JSON.stringify({
				navigation: {
					tabs: [{ tab: "Learn", groups: [{ group: "Start", pages: ["index", "guides/index", "storage"] }] }],
				},
				redirects: [
					{ source: "/old-home", destination: "/index" },
					{ source: "/old-root", destination: "/" },
					{ source: "/old-trailing", destination: "/storage/" },
					{ source: "/old-nested", destination: "/guides" },
					{ source: "/old-wildcard/:slug*", destination: "/new/:slug*" },
					{ source: "/libsql", destination: "/storage#moving-off-libsql" },
					{ source: "/legacy-div", destination: "/storage#legacy-section" },
					{ source: "/single-quoted-div", destination: "/storage#single-quoted-id" },
					{ source: "/plain-heading", destination: "/storage#whats-next" },
					{ source: "/external", destination: "https://example.com/docs" },
				],
			}),
			"index.md": "# Home\n\nSee [Storage](/storage).\n",
			"guides/index.md": "# Guides\n",
			"storage.md": [
				"# Storage",
				"",
				"## Move off libSQL {#moving-off-libsql}",
				"",
				'<div id="legacy-section" />',
				"",
				"<div id='single-quoted-id' />",
				"",
				"## What's next",
				"",
			].join("\n"),
			".agents/context/DESIGN.md": "# Internal docs note\n",
		});

		const result = validateDocsLinks(docsDir, repoRoot);
		assert.deepEqual(result.findings, []);
	});

	it("reports an orphaned Markdown page missing from docs.json navigation", () => {
		const { repoRoot, docsDir } = createFixture({
			"docs.json": JSON.stringify({
				navigation: { tabs: [{ tab: "Learn", groups: [{ group: "Start", pages: ["index"] }] }] },
			}),
			"index.md": "# Home\n",
			"guides/unlisted.md": "# Unlisted guide\n",
		});

		const result = validateDocsLinks(docsDir, repoRoot);
		assert.equal(result.findings.length, 1);
		assert.equal(result.findings[0]?.kind, "orphan-doc-page");
		assert.equal(result.findings[0]?.target, "guides/unlisted");
	});

	it("reports docs.json redirects targeting missing, hidden, traversal, or .md-suffixed paths", () => {
		const { repoRoot, docsDir } = createFixture({
			"docs.json": JSON.stringify(
				{
					navigation: { tabs: [{ tab: "Learn", groups: [{ group: "Start", pages: ["index", "storage"] }] }] },
					redirects: [
						{ source: "/legacy", destination: "/removed-page" },
						{ source: "/internal", destination: "/.agents/context/DESIGN" },
						{ source: "/traversal", destination: "/guides/../storage" },
						{ source: "/with-ext", destination: "/storage.md" },
					],
				},
				null,
				2,
			),
			"index.md": "# Home\n",
			"storage.md": "# Storage\n",
			".agents/context/DESIGN.md": "# Internal\n",
		});

		const result = validateDocsLinks(docsDir, repoRoot);
		assert.equal(result.findings.length, 4);
		assert.deepEqual(
			result.findings.map((finding) => [finding.kind, finding.target]),
			[
				["missing-redirect-target", "/removed-page"],
				["missing-redirect-target", "/.agents/context/DESIGN"],
				["missing-redirect-target", "/guides/../storage"],
				["bad-extension", "/storage.md"],
			],
		);
	});

	it("reports a docs.json redirect targeting a missing anchor (ignoring fenced blocks, inline code, data-id, and quoted attribute values)", () => {
		const { repoRoot, docsDir } = createFixture({
			"docs.json": JSON.stringify(
				{
					navigation: { tabs: [{ tab: "Learn", groups: [{ group: "Start", pages: ["index", "storage"] }] }] },
					redirects: [
						{ source: "/old-anchor", destination: "/storage#does-not-exist" },
						{ source: "/code-anchor", destination: "/storage#only-code" },
						{ source: "/data-id-anchor", destination: "/storage#metadata" },
						{ source: "/title-attr-anchor", destination: "/storage#not-an-id" },
					],
				},
				null,
				2,
			),
			"index.md": "# Home\n",
			"storage.md": [
				"# Storage",
				"",
				'Inline example: `<span id="only-code" />`',
				"",
				'<div data-id="metadata" />',
				"",
				`<div title='Metadata with id="not-an-id"' />`,
				"",
				"````markdown",
				"```text",
				"example",
				"```",
				"## Does not exist",
				"````",
				"",
			].join("\n"),
		});

		const result = validateDocsLinks(docsDir, repoRoot);
		assert.equal(result.findings.length, 4);
		assert.deepEqual(
			result.findings.map((finding) => [finding.kind, finding.target]),
			[
				["missing-redirect-anchor", "/storage#does-not-exist"],
				["missing-redirect-anchor", "/storage#only-code"],
				["missing-redirect-anchor", "/storage#metadata"],
				["missing-redirect-anchor", "/storage#not-an-id"],
			],
		);
	});
});
