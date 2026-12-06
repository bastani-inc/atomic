import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";
import type { Comment, TSInterfaceDeclaration, TSTypeElement } from "@babel/types";
import { test } from "vitest";
import { repositoryRoot } from "../../vitest.base.js";

const TYPES = "packages/coding-agent/src/core/snapshots/types.ts";
const HOST_GUIDE = "packages/coding-agent/docs/worktree-snapshots/host-integration.md";
const EXAMPLE = "packages/coding-agent/test/types/snapshot-mount-controller-docs-example.ts";

/** The interfaces a host implements or receives when it brings its own mount controller. */
const HOST_CONTRACT = [
	"SnapshotMountController",
	"SnapshotMountContext",
	"SnapshotCheckpointContext",
	"SnapshotCheckpointResult",
] as const;

interface DocumentedInterface {
	readonly declaration: TSInterfaceDeclaration;
	/** The comments before `export interface`, where its TSDoc sits. */
	readonly comments: readonly Comment[];
}

function exportedInterfaces(text: string): Map<string, DocumentedInterface> {
	const found = new Map<string, DocumentedInterface>();
	for (const statement of parse(text, { sourceType: "module", plugins: ["typescript"] }).program.body) {
		if (statement.type === "ExportNamedDeclaration" && statement.declaration?.type === "TSInterfaceDeclaration") {
			found.set(statement.declaration.id.name, {
				declaration: statement.declaration,
				comments: statement.leadingComments ?? [],
			});
		}
	}
	return found;
}

function hasTsDoc(comments: readonly Comment[] | null | undefined): boolean {
	return (comments ?? []).some((comment) => comment.type === "CommentBlock" && comment.value.startsWith("*"));
}

function memberName(member: TSTypeElement): string {
	if (
		(member.type === "TSPropertySignature" || member.type === "TSMethodSignature") &&
		member.key.type === "Identifier"
	) {
		return member.key.name;
	}
	return member.type;
}

test("every interface and member of the host mount contract has TSDoc", () => {
	const declared = exportedInterfaces(readFileSync(join(repositoryRoot, TYPES), "utf8"));
	const undocumented: string[] = [];
	for (const name of HOST_CONTRACT) {
		const found = declared.get(name);
		assert.ok(found, `${TYPES} exports ${name}`);
		if (!hasTsDoc(found.comments)) undocumented.push(name);
		for (const member of found.declaration.body.body) {
			if (!hasTsDoc(member.leadingComments)) undocumented.push(`${name}.${memberName(member)}`);
		}
	}
	assert.deepEqual(undocumented, []);
});

test("the host integration guide's mount controller example is the one the type tests compile", () => {
	const guide = readFileSync(join(repositoryRoot, HOST_GUIDE), "utf8");
	const start = guide.indexOf("\n## Bring your own mount controller\n");
	assert.ok(start >= 0, `${HOST_GUIDE} has a "Bring your own mount controller" section`);
	const end = guide.indexOf("\n## ", start + 1);
	const block = /```typescript\n([\s\S]*?)```/.exec(guide.slice(start, end < 0 ? undefined : end))?.[1];
	assert.ok(block, "the section has a typescript example");
	const compiled = readFileSync(join(repositoryRoot, EXAMPLE), "utf8")
		.split("\n")
		.filter((line) => !line.startsWith("// "))
		.join("\n")
		.replace('"../../src/index.ts"', '"@bastani/atomic"')
		.replace(/^\t+/gm, (tabs) => "  ".repeat(tabs.length));
	assert.equal(block, compiled);
});
