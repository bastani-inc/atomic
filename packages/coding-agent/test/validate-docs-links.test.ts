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

	it("reports docs.json redirects targeting missing or hidden pages", () => {
		const { repoRoot, docsDir } = createFixture({
			"docs.json": JSON.stringify(
				{
					navigation: { tabs: [{ tab: "Learn", groups: [{ group: "Start", pages: ["index"] }] }] },
					redirects: [
						{ source: "/legacy", destination: "/removed-page" },
						{ source: "/internal", destination: "/.agents/context/DESIGN" },
					],
				},
				null,
				2,
			),
			"index.md": "# Home\n",
			".agents/context/DESIGN.md": "# Internal\n",
		});

		const result = validateDocsLinks(docsDir, repoRoot);
		assert.equal(result.findings.length, 2);
		assert.deepEqual(
			result.findings.map((finding) => [finding.kind, finding.target]),
			[
				["missing-redirect-target", "/removed-page"],
				["missing-redirect-target", "/.agents/context/DESIGN"],
			],
		);
	});

	it("reports a docs.json redirect targeting a missing anchor on an existing page (ignoring nested fenced blocks)", () => {
		const { repoRoot, docsDir } = createFixture({
			"docs.json": JSON.stringify(
				{
					navigation: { tabs: [{ tab: "Learn", groups: [{ group: "Start", pages: ["index", "storage"] }] }] },
					redirects: [{ source: "/old-anchor", destination: "/storage#does-not-exist" }],
				},
				null,
				2,
			),
			"index.md": "# Home\n",
			"storage.md": "# Storage\n\n````markdown\n```text\nexample\n```\n## Does not exist\n````\n",
		});

		const result = validateDocsLinks(docsDir, repoRoot);
		assert.equal(result.findings.length, 1);
		assert.equal(result.findings[0]?.kind, "missing-redirect-anchor");
		assert.equal(result.findings[0]?.target, "/storage#does-not-exist");
	});
});
