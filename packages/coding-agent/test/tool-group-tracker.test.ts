import assert from "node:assert/strict";
import { test } from "vitest";
import type { ToolGroupRole } from "../src/modes/interactive/components/tool-block.ts";
import { ToolGroupTracker } from "../src/modes/interactive/components/tool-group-tracker.ts";

function roleText(role: ToolGroupRole | undefined): string {
	if (role === undefined || role.kind === "standalone") return "alone";
	if (role.kind === "hidden") return "hidden";
	const clauses = role.clauses
		.map((clause) => `${clause.family}:${clause.count}${clause.images ? `(${clause.images} images)` : ""}`)
		.join(",");
	return `head ${clauses}${role.running ? " running" : ""}`;
}

function harness(groupBash: boolean) {
	const tracker = new ToolGroupTracker({ groupBash });
	const roles = new Map<string, ToolGroupRole>();
	const order: string[] = [];
	const call = (id: string, toolName: string) => {
		order.push(id);
		tracker.append(id, toolName, "pending", (role) => roles.set(id, role));
	};
	const view = () => order.map((id) => `${id}=${roleText(roles.get(id))}`).join(" ");
	return { tracker, call, view };
}

test("three done reads and a done bash collapse into one row in stage and subagent views (#5350)", () => {
	const { tracker, call, view } = harness(true);
	for (const [id, tool] of [
		["r1", "read"],
		["r2", "read"],
		["b1", "bash"],
		["r3", "read"],
	] as const) {
		call(id, tool);
		tracker.settle(id, "done");
	}
	assert.equal(view(), "r1=head read:3,bash:1 r2=hidden b1=hidden r3=hidden");
});

test("the main view keeps bash calls out of groups and lets them split the reads around them (#5350)", () => {
	const { tracker, call, view } = harness(false);
	for (const [id, tool] of [
		["r1", "read"],
		["r2", "read"],
		["b1", "bash"],
		["r3", "read"],
	] as const) {
		call(id, tool);
		tracker.settle(id, "done");
	}
	assert.equal(view(), "r1=head read:2 r2=hidden b1=alone r3=head read:1");
});

test("a failed call renders alone and splits the group; groups resume after it (#5350)", () => {
	const { tracker, call, view } = harness(true);
	for (const [id, state] of [
		["a", "done"],
		["b", "done"],
		["c", "failed"],
		["d", "done"],
		["e", "done"],
	] as const) {
		call(id, "read");
		tracker.settle(id, state);
	}
	assert.equal(view(), "a=head read:2 b=hidden c=alone d=head read:2 e=hidden");
});

test("a running call joins its group when it is appended, and the group runs until every call settles (#8017)", () => {
	const { tracker, call, view } = harness(true);
	call("a", "read");
	tracker.settle("a", "done");
	call("b", "search");
	tracker.settle("b", "done");
	call("c", "ls");
	assert.equal(view(), "a=head read:1,search:1,list:1 running b=hidden c=hidden");
	tracker.settle("c", "done");
	assert.equal(view(), "a=head read:1,search:1,list:1 b=hidden c=hidden");
});

test("a lone call is a group of one from its first frame, so it keeps its shape when the next call joins (#8017)", () => {
	const { tracker, call, view } = harness(false);
	call("a", "read");
	assert.equal(view(), "a=head read:1 running");
	tracker.settle("a", "done");
	assert.equal(view(), "a=head read:1");
	call("b", "find");
	assert.equal(view(), "a=head read:1,find:1 running b=hidden");
	tracker.settle("b", "done");
	assert.equal(view(), "a=head read:1,find:1 b=hidden");
});

test("calls of a parallel batch are grouped while they run, in any order they finish (#8017)", () => {
	const { tracker, call, view } = harness(false);
	for (const id of ["a", "b", "c"]) call(id, "read");
	assert.equal(view(), "a=head read:3 running b=hidden c=hidden");
	tracker.settle("c", "done");
	tracker.settle("a", "done");
	assert.equal(view(), "a=head read:3 running b=hidden c=hidden");
	tracker.settle("b", "done");
	assert.equal(view(), "a=head read:3 b=hidden c=hidden");
});

test("a group counts the reads that returned images apart from the files (#8017)", () => {
	const tracker = new ToolGroupTracker();
	const roles = new Map<string, ToolGroupRole>();
	for (const id of ["a", "b", "c"]) tracker.append(id, "read", "pending", (role) => roles.set(id, role));
	tracker.settle("a", "done", true);
	tracker.settle("b", "done");
	tracker.settle("c", "done", true);
	assert.equal(roleText(roles.get("a")), "head read:3(2 images)");
});

test("a non-grouping call ends the running group, and calls after it start a new one (#8017)", () => {
	const { tracker, call, view } = harness(false);
	call("a", "read");
	call("e", "edit");
	call("b", "read");
	assert.equal(view(), "a=head read:1 running e=alone b=head read:1 running");
	tracker.settle("e", "done");
	tracker.settle("a", "done");
	tracker.settle("b", "done");
	assert.equal(view(), "a=head read:1 e=alone b=head read:1");
});

test("prose and other tool families break groups; clauses keep first-appearance order (#5350)", () => {
	const { tracker, call, view } = harness(true);
	for (const [id, tool] of [
		["f1", "find"],
		["r1", "read"],
		["f2", "find"],
	] as const) {
		call(id, tool);
		tracker.settle(id, "done");
	}
	tracker.break();
	call("r2", "read");
	tracker.settle("r2", "done");
	call("e1", "edit");
	tracker.settle("e1", "done");
	call("r3", "read");
	tracker.settle("r3", "done");
	call("r4", "read");
	tracker.settle("r4", "done");
	assert.equal(view(), "f1=head find:2,read:1 r1=hidden f2=hidden r2=head read:1 e1=alone r3=head read:2 r4=hidden");
});

test("a member that fails after joining splits the group it was in (#5350)", () => {
	const { tracker, call, view } = harness(true);
	for (const id of ["a", "b", "c"]) {
		call(id, "read");
		tracker.settle(id, "done");
	}
	tracker.settle("b", "failed");
	assert.equal(view(), "a=head read:1 b=alone c=head read:1");
});

test("a running call that fails leaves its group, and the calls after it form their own (#8017)", () => {
	const { tracker, call, view } = harness(false);
	for (const id of ["a", "b", "c"]) call(id, "read");
	tracker.settle("a", "done");
	tracker.settle("b", "failed");
	assert.equal(view(), "a=head read:1 b=alone c=head read:1 running");
	tracker.settle("c", "done");
	assert.equal(view(), "a=head read:1 b=alone c=head read:1");
});

test("a call still running at a break stays in its group, and later calls start a new group (#5350)", () => {
	const { tracker, call, view } = harness(true);
	call("a", "read");
	tracker.settle("a", "done");
	call("b", "read");
	tracker.break();
	call("c", "read");
	tracker.settle("c", "done");
	call("d", "read");
	tracker.settle("d", "done");
	assert.equal(view(), "a=head read:2 running b=hidden c=head read:2 d=hidden");
	tracker.settle("b", "done");
	assert.equal(view(), "a=head read:2 b=hidden c=head read:2 d=hidden");
});

test("a returned call whose work continues in the background stays alone and splits the group (#5350)", () => {
	const { tracker, call, view } = harness(true);
	for (const [id, tool, state] of [
		["a", "read", "done"],
		["b", "read", "done"],
		["y", "bash", "background"],
		["c", "read", "done"],
		["d", "read", "done"],
	] as const) {
		call(id, tool);
		tracker.settle(id, state);
	}
	assert.equal(view(), "a=head read:2 b=hidden y=alone c=head read:2 d=hidden");
});

function provisionalHarness() {
	const tracker = new ToolGroupTracker();
	const provisional = new Map<string, boolean>();
	const call = (id: string, toolName: string) =>
		tracker.append(id, toolName, "pending", (_role, _head, value) => provisional.set(id, value));
	const view = (ids: readonly string[]) =>
		ids.map((id) => `${id}=${provisional.get(id) === true ? "P" : "-"}`).join(" ");
	return { tracker, call, view };
}

test("a finished read is never left on its own waiting for the reads still running next to it (#8017)", () => {
	const { tracker, call, view } = provisionalHarness();
	for (const id of ["a", "b", "c"]) call(id, "read");
	tracker.settle("c", "done");
	tracker.settle("a", "done");
	assert.equal(view(["a", "b", "c"]), "a=- b=- c=-");
	tracker.settle("b", "failed");
	assert.equal(view(["a", "b", "c"]), "a=- b=- c=-");
});
