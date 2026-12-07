import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "vitest";
import { AgentTaskHost } from "../src/core/tasks/agent-adapter.ts";
import { taskOwnerIdentity } from "../src/core/tasks/owner-identity.ts";

function newHost(): AgentTaskHost {
	return new AgentTaskHost({
		scope: { kind: "session", sessionId: `identity-${randomUUID()}` },
		authorizeLaunch() {},
	});
}

/** Whether any property `target` or its prototypes have, getters too, reads `value`. */
function exposes(target: object, value: object): boolean {
	for (let at: object | null = target; at !== null && at !== Object.prototype; at = Object.getPrototypeOf(at))
		for (const key of Reflect.ownKeys(at)) if (Reflect.get(at, key, target) === value) return true;
	return false;
}

test("a task owner's identity is the same through every extension generation's view, and goes when the owner closes", async () => {
	const host = newHost();
	const other = newHost();
	const identity = taskOwnerIdentity(host);
	assert.ok(identity);
	assert.notEqual(taskOwnerIdentity(other), identity, "another owner has its own identity");

	// A reload retires one generation's view and gives the next its own: both name the owner's one identity.
	const before = AgentTaskHost.generationView(host, () => {});
	const after = AgentTaskHost.generationView(host, () => {});
	assert.equal(taskOwnerIdentity(before.host), identity);
	before.retire();
	assert.equal(taskOwnerIdentity(after.host), identity);
	// Neither the owner nor a view an extension holds carries it: only the shipped subagents extension is given the lookup.
	assert.equal(exposes(host, identity), false);
	assert.equal(exposes(after.host, identity), false);

	await host.close("session-close");
	assert.equal(taskOwnerIdentity(host), undefined);
	assert.equal(taskOwnerIdentity(after.host), undefined);
	await other.close("session-close");
});
