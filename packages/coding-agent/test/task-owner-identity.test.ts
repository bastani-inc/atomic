import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "vitest";
import { AgentTaskHost, TASK_OWNER_IDENTITY } from "../src/core/tasks/agent-adapter.ts";

function newHost(): AgentTaskHost {
	return new AgentTaskHost({
		scope: { kind: "session", sessionId: `identity-${randomUUID()}` },
		authorizeLaunch() {},
	});
}

test("a task owner's identity is the same through every extension generation's view, and goes when the owner closes", async () => {
	const host = newHost();
	const other = newHost();
	const identity = host[TASK_OWNER_IDENTITY];
	assert.ok(identity);
	assert.notEqual(other[TASK_OWNER_IDENTITY], identity, "another owner has its own identity");

	// A reload retires one generation's view and gives the next its own: both see the owner's one identity.
	const before = AgentTaskHost.generationView(host, () => {});
	const after = AgentTaskHost.generationView(host, () => {});
	assert.equal(before.host[TASK_OWNER_IDENTITY], identity);
	before.retire();
	assert.equal(after.host[TASK_OWNER_IDENTITY], identity);

	await host.close("session-close");
	assert.equal(host[TASK_OWNER_IDENTITY], undefined);
	assert.equal(after.host[TASK_OWNER_IDENTITY], undefined);
	await other.close("session-close");
});
