import assert from "node:assert/strict";
import { test } from "vitest";
import {
	liveOwnerlessAdmissions,
	runOwnerlessChild,
} from "../../packages/subagents/src/runs/foreground/ownerless-children.js";
import {
	type AdmittedSubagentChild,
	latestSubagentAttempt,
	recordSubagentAdmission,
} from "../../packages/subagents/src/runs/foreground/released-child-resume.js";
import { collectGarbage, trackCollection } from "../helpers/collect-garbage.js";

test("resume drops admission data with the SDK launch handle (#5560)", async () => {
	const owner = "admission-owner";
	const tracked = trackCollection();
	async function launchAndFinish() {
		const finish = Promise.withResolvers<void>();
		const launch = runOwnerlessChild({
			agent: "worker",
			task: "finish",
			cwd: ".",
			options: { runId: "admission-identity" },
			recordChild: { ownerSessionId: owner, record() {} },
			runSync: async () => {
				await finish.promise;
				return {
					agent: "worker",
					task: "finish",
					status: "ok",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				};
			},
		});
		const [identity] = liveOwnerlessAdmissions(owner);
		assert.ok(identity);
		assert.equal(identity.taskId, launch.launchId);
		assert.equal(latestSubagentAttempt(identity), undefined, "an ownerless launch keeps no latest attempt");
		tracked.track(identity);
		finish.resolve();
		await launch.result;
	}
	await launchAndFinish();
	assert.deepEqual([...liveOwnerlessAdmissions(owner)], []);
	await collectGarbage();
	assert.deepEqual(tracked.uncollected(), [], "the admission lookup must not keep the retired identity reachable");
});

test("a child's latest attempt outlives the eviction of its newest task, and goes once its task host lets every task of it go", async () => {
	const tracked = trackCollection();
	const admit = (handle: object, taskId: string): AdmittedSubagentChild => {
		const child = {
			ownerSessionId: "attempt-owner",
			childId: "attempt-run:0",
			runId: "attempt-run",
			agent: "worker",
			taskId,
		};
		recordSubagentAdmission(handle, child, { inTaskHost: true });
		return child;
	};
	// The task host holds each admitted task's lease; this stands in for the one of the child's first task.
	let firstLease: object | undefined = {};
	let first: AdmittedSubagentChild | undefined = admit(firstLease, "task-9-0-1");
	// The newest attempt's lease goes when the host evicts its task.
	(() => admit({}, "task-9-0-2"))();
	await collectGarbage();
	((admitted: AdmittedSubagentChild) => {
		const latest = latestSubagentAttempt(admitted);
		assert.equal(latest?.taskId, "task-9-0-2", "the first task's admission still finds the evicted newer attempt");
		tracked.track(latest as object);
	})(first);
	firstLease = undefined;
	first = undefined;
	await collectGarbage();
	assert.deepEqual(tracked.uncollected(), [], "nothing keeps the child's latest attempt once its tasks are gone");
});
