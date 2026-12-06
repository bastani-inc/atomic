import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { restoreFilesResultText } from "../../packages/coding-agent/src/core/agent-session-snapshots.js";
import type { RestoreFilesReport } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { showFilesRestoreOutcome } from "../../packages/coding-agent/src/modes/interactive/interactive-session-routing.ts";

const restored: RestoreFilesReport = {
	status: "restored",
	generation: 3,
	previousGeneration: 7,
	savedGeneration: 8,
	differences: [],
	programs: [],
	ms: 12,
};

describe("what a person reads after restoring a point's files", () => {
	test("a clean restore names the version and the way back, which depends on how the files came back", () => {
		assert.equal(
			restoreFilesResultText(restored),
			"Restored the files saved as version 3. Your files from before are saved as version 7; to go back to them, open /tree, select where you were, and choose Restore files.",
		);
		assert.equal(
			restoreFilesResultText(restored, "fork"),
			"Restored the files saved as version 3. Your files from before are saved as version 7 in the session you forked from; to go back to them, switch to it with /resume, open /tree, select where you were, and choose Restore files.",
		);
		if (process.platform !== "win32") {
			assert.equal(
				restoreFilesResultText(restored, { here: "/work/app" }),
				"Restored the files saved as version 3. Your files from before are saved as version 7; to go back to them, quit Atomic, then run `cd /work && atomic snapshots rollback --generation 7 --worktree /work/app`.",
			);
		}
	});

	test("files that already match say nothing changed", () => {
		assert.equal(
			restoreFilesResultText({ ...restored, status: "already-current" }),
			"The files already match version 3, so nothing changed.",
		);
	});

	test("a restore with differences names at most five paths, the programs, and where replaced files were kept", () => {
		assert.equal(
			restoreFilesResultText({
				...restored,
				status: "restored-with-differences",
				differences: ["a.js", "b.js", "c.js", "d.js", "e.js", "f.js", "g.js"],
				programs: ["node (pid 41)"],
				keptIn: ".atomic-restore-files-1234",
			}),
			"Restored the files saved as version 3, but another program changed some of them while or after they were restored: `a.js`, `b.js`, `c.js`, `d.js`, `e.js`, and 2 more; and these programs started using the worktree meanwhile, so what they write may not match it: node (pid 41). Stop those programs, then restore again. Atomic kept files it replaced in `.atomic-restore-files-1234` at the top of the worktree instead of deleting them; delete that folder once nothing needs them. Your files from before are saved as version 7; to go back to them, open /tree, select where you were, and choose Restore files.",
		);
		assert.equal(
			restoreFilesResultText({ ...restored, status: "restored-with-differences", differences: ["app.js"] }),
			"Restored the files saved as version 3, but another program changed some of them while or after they were restored: `app.js`. Stop those programs, then restore again. Your files from before are saved as version 7; to go back to them, open /tree, select where you were, and choose Restore files.",
		);
		assert.equal(
			restoreFilesResultText({ ...restored, status: "restored-with-differences" }),
			"Restored the files saved as version 3, but a program may have written files while they were restored. Stop those programs, then restore again. Your files from before are saved as version 7; to go back to them, open /tree, select where you were, and choose Restore files.",
		);
	});

	test("the terminal UI shows a clean restore as status, one with differences as a warning, and a failure as an error", () => {
		const shown: string[] = [];
		const mode = {
			showStatus: (text: string) => shown.push(`status: ${text}`),
			showWarning: (text: string) => shown.push(`warning: ${text}`),
			showError: (text: string) => shown.push(`error: ${text}`),
		} as unknown as Parameters<typeof showFilesRestoreOutcome>[0];

		showFilesRestoreOutcome(mode, { filesRestored: restored });
		showFilesRestoreOutcome(mode, {
			filesRestored: { ...restored, status: "restored-with-differences", differences: ["app.js"] },
		});
		showFilesRestoreOutcome(mode, { filesRestoreError: { code: "busy", message: "The worktree is in use" } });
		showFilesRestoreOutcome(mode, {
			filesRestoreError: { code: "io", message: "Disk full.", previousGeneration: 7 },
		});
		showFilesRestoreOutcome(mode, {});

		assert.deepEqual(shown, [
			`status: ${restoreFilesResultText(restored)}`,
			`warning: ${restoreFilesResultText({ ...restored, status: "restored-with-differences", differences: ["app.js"] })}`,
			"error: The files weren't restored, and nothing in the worktree changed: The worktree is in use. To try again, open /tree, select the point you went to, and choose Restore files.",
			"error: Restoring the files stopped part way: Disk full. Some files are from the restored version and some from before. To finish it, open /tree, select the point you went to, and choose Restore files. Your files from before are saved as version 7; to go back to them, open /tree, select where you were, and choose Restore files.",
		]);
	});
});
