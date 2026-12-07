import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { WORKTREE_REPLY_WAIT_MS } from "../../packages/subagents/src/runs/foreground/run-worktrees.js";
import {
	gitOutput,
	harness,
	initGitRepository,
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
	launchWorktreeRun,
	RECORD_WAIT_MS,
	resumedTaskId,
	runCleanups,
	settled,
	text,
	waitForWorktreeCleanup,
} from "./subagents-run-control-helpers.js";

afterEach(runCleanups);

test(
	"a failed resume bounds a stalled git status, stops its helper, and keeps the worktree (#5589)",
	async () => {
		const h = harness();
		initGitRepository(h.cwd);
		const sibling = Promise.withResolvers<void>();
		h.finishOn.set("pause-this", Promise.withResolvers<void>());
		h.finishOn.set("sibling", sibling);
		const [a, b] = await launchWorktreeRun(h, ["pause-this", "sibling"]);
		assert.ok(a && b?.taskId);
		await h.waitForLatest(a.childId, (record) => !!record.childSessionId);
		const draft = join(a.cwd, "draft.md");
		writeFileSync(draft, "keep this");
		await h.call({ action: "pause", id: a.childId });
		sibling.resolve();
		await settled(h, b.taskId);
		await waitForWorktreeCleanup(h, b);
		const tools = join(h.cwd, ".git", "monitor-test");
		mkdirSync(tools);
		const marker = join(tools, "port"),
			stop = join(tools, "stop");
		const helper = join(tools, "monitor.cjs");
		// The helper's source is fixed; its paths arrive as arguments.
		writeFileSync(
			helper,
			"const fs = require('node:fs'); const [marker, stop] = process.argv.slice(2); const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => fs.writeFileSync(marker, String(s.address().port))); setInterval(() => { if (fs.existsSync(stop)) process.exit(1); }, 40);",
		);
		const monitor = join(tools, "monitor");
		const shellArgs = [process.execPath, helper, marker, stop].map((path) => `'${path.replaceAll("\\", "/")}'`);
		writeFileSync(monitor, `#!/bin/sh\nexec ${shellArgs.join(" ")}\n`);
		chmodSync(monitor, 0o755);
		const savedPath = process.env.PATH;
		if (process.platform !== "win32") {
			const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
			const fake = join(tools, "git");
			writeFileSync(
				fake,
				`#!/bin/sh\nif [ "$3" = status ]; then exec '${realGit}' -c core.fsmonitor='${monitor}' "$@"; fi\nexec '${realGit}' "$@"\n`,
			);
			chmodSync(fake, 0o755);
		}
		// Arm only after the worktree is prepared: the blocked command belongs to the failed resume's sweep.
		Object.defineProperty(h, "agentDefined", {
			get() {
				if (process.platform === "win32")
					gitOutput(h.cwd, ["config", "core.fsmonitor", monitor.replaceAll("\\", "/")]);
				else process.env.PATH = `${tools}${delimiter}${savedPath}`;
				return false;
			},
		});
		// A healthy helper never exits on its own. Release it even on the pre-fix failure, so no child is leaked.
		let release: ReturnType<typeof setTimeout> | undefined;
		try {
			const failed = h.call({ action: "resume", id: a.childId });
			await vi.waitFor(() => assert.ok(existsSync(marker)), { timeout: RECORD_WAIT_MS });
			release = setTimeout(() => writeFileSync(stop, "release"), 2 * WORKTREE_REPLY_WAIT_MS);
			const reply = await failed;
			assert.equal(reply.isError, true);
			assert.match(text(reply), /worktree cleanup .*?(timed out|continues in the background)/i);
			const port = Number(readFileSync(marker, "utf8"));
			await vi.waitFor(
				() =>
					new Promise<void>((resolve, reject) => {
						const server = createServer().once("error", reject);
						server.listen(port, "127.0.0.1", () => server.close(() => resolve()));
					}),
				{ timeout: WORKTREE_REPLY_WAIT_MS },
			);
			assert.equal(existsSync(stop), false, "Atomic ended the helper; the test never released it");
			assert.equal(readFileSync(draft, "utf8"), "keep this");
		} finally {
			clearTimeout(release);
			writeFileSync(stop, "release");
			process.env.PATH = savedPath;
			if (process.platform === "win32") gitOutput(h.cwd, ["config", "--unset", "core.fsmonitor"]);
			Object.defineProperty(h, "agentDefined", { value: true, writable: true });
		}
		const resumedSibling = Promise.withResolvers<void>();
		h.finishOn.set("keep running", resumedSibling);
		const task = resumedTaskId(await h.call({ action: "resume", id: b.childId, message: "keep running" }));
		try {
			await h.waitForLatest(b.childId, (record) => record.taskId === task && !!record.childSessionId);
			h.agentDefined = false;
			const again = await h.call({ action: "resume", id: a.childId });
			assert.match(text(again), /worktree kept until the other children in this batch finish\.$/i);
			assert.doesNotMatch(text(again), /timed out/);
		} finally {
			resumedSibling.resolve();
			await settled(h, task);
			await waitForWorktreeCleanup(h, b);
		}
	},
	LAUNCH_QUIT_RESUME_TIMEOUT_MS,
);
