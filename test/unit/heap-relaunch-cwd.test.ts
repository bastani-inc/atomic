import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const cli = fileURLToPath(new URL("../../packages/coding-agent/dist/cli.js", import.meta.url));

function cwdOf(pid: number): string | undefined {
	try {
		return readlinkSync(`/proc/${pid}/cwd`);
	} catch {
		return undefined;
	}
}

test.skipIf(process.platform !== "linux")(
	"a headless run relaunched with a larger heap leaves its start folder in the waiting parent, not in the child",
	{ timeout: 60_000 },
	async () => {
		const folder = realpathSync(mkdtempSync(join(tmpdir(), "atomic-relaunch-cwd-")));
		const parent = spawn(process.execPath, [cli, "--mode", "rpc"], {
			cwd: folder,
			env: { ...process.env, ATOMIC_HEAP_MB: "1234" },
			stdio: ["pipe", "ignore", "ignore"],
		});
		try {
			const deadline = Date.now() + 30_000;
			let parentCwd = cwdOf(parent.pid!);
			while (parentCwd === folder && Date.now() < deadline) {
				await sleep(100);
				parentCwd = cwdOf(parent.pid!);
			}

			assert.equal(parentCwd, parse(process.execPath).root);
			const children = readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, "utf8").trim().split(/\s+/u);
			assert.deepEqual(
				children.map((pid) => cwdOf(Number(pid))),
				[folder],
			);
		} finally {
			parent.kill("SIGTERM");
			await new Promise((resolve) => parent.once("exit", resolve));
			rmSync(folder, { recursive: true, force: true });
		}
	},
);
