import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { startUnfreezeGuard } from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function marker(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-unfreeze-guard-"));
	tempDirs.push(dir);
	return join(dir, "ran");
}

async function until(condition: () => boolean, ms = 5_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return condition();
}

function running(pid: number): boolean {
	try {
		const state = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[0];
		return state !== undefined && state !== "Z";
	} catch {
		return false;
	}
}

/** The process group and session of `pid`, from `/proc/<pid>/stat`. */
function groupAndSession(pid: number | "self"): { readonly group: string; readonly session: string } {
	const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
	return { group: fields[2]!, session: fields[3]! };
}

describe.skipIf(process.platform !== "linux")("the guard that resumes a paused worktree", () => {
	test("runs its command when the process that paused the worktree ends without resuming it", async () => {
		const ran = marker();
		const guard = await startUnfreezeGuard(["/bin/sh", "-c", `echo resumed > "${ran}"`]);
		guard.fire();
		assert.ok(await until(() => existsSync(ran)), "the guard ran its command");
		assert.equal(readFileSync(ran, "utf8"), "resumed\n");
	});

	test("does nothing once the worktree was resumed", async () => {
		const ran = marker();
		const guard = await startUnfreezeGuard(["/bin/sh", "-c", `echo resumed > "${ran}"`]);
		guard.disarm();
		assert.ok(await until(() => !running(guard.pid)), "the guard exits");
		assert.equal(existsSync(ran), false);
	});

	test("outlives a signal to the saving process's group and never holds the worktree busy", async () => {
		const ran = marker();
		const guard = await startUnfreezeGuard(["/bin/sh", "-c", `echo resumed > "${ran}"`]);
		try {
			const own = groupAndSession("self");
			const its = groupAndSession(guard.pid);
			assert.notEqual(its.group, own.group, "a signal to this process group does not reach it");
			assert.notEqual(its.session, own.session, "a closed terminal does not hang it up");
			assert.equal(readlinkSync(`/proc/${guard.pid}/cwd`), "/");
			assert.equal(existsSync(ran), false, "it waits while the worktree is paused");
		} finally {
			guard.disarm();
		}
	});
});
