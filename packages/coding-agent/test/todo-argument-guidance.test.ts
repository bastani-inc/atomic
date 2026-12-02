import assert from "node:assert/strict";
import { test } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { executeTodoToolAction } from "../src/core/tools/todos-execute.ts";
import { isTodoClosed } from "../src/core/tools/todos-model.ts";
import { TodoParams } from "../src/core/tools/todos-types.ts";

test("a todo action without an id names the action and the id form (#6971)", async () => {
	const ctx = { cwd: process.cwd() } as ExtensionContext;
	for (const action of ["get", "update", "append", "claim", "release", "delete"] as const) {
		const result = await executeTodoToolAction({ action }, ctx);
		assert.deepEqual(result.content, [
			{ type: "text", text: `Error: id required for ${action}. Pass the todo's id, such as TODO-1a2b3c4d.` },
		]);
		assert.deepEqual(result.details, { action, error: "id required" });
	}
});

test("the todo status description names the statuses that close a todo (#6971)", () => {
	const description = TodoParams.properties.status.description ?? "";
	const closing = [...description.matchAll(/"([a-z-]+)"/g)].map(([, status]) => status).filter(isTodoClosed);
	assert.deepEqual(closing, ["closed", "done"]);
});
