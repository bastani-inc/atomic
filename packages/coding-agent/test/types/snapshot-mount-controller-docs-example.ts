// The example in docs/worktree-snapshots/host-integration.md ("Bring your own mount controller"), compiled as written
// except for the import path. test/unit/snapshot-mount-controller-host-contract.test.ts keeps the two the same.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { type SnapshotMountController, saveSnapshot } from "../../src/index.ts";

const run = promisify(execFile);
const diskTool = "/usr/local/sbin/pool-disk";
const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined);

const mountController: SnapshotMountController = {
	async mount({ imagePath, mountPoint }) {
		await run("sudo", [diskTool, "attach", imagePath, mountPoint]);
	},
	async unmount({ imagePath, mountPoint, force }) {
		await run("sudo", [diskTool, "detach", imagePath, mountPoint, ...(force ? ["--force"] : [])]);
	},
	async isMounted(mountPoint) {
		try {
			await run("mountpoint", ["--quiet", mountPoint]);
			return true;
		} catch (error) {
			if (codeOf(error) === 32) return false;
			const folderMissing = await stat(mountPoint).then(
				() => false,
				(statError: unknown) => codeOf(statError) === "ENOENT",
			);
			if (folderMissing) return false;
			throw error;
		}
	},
};

const report = await saveSnapshot({
	cwd: "/srv/pool/worktrees/doc-42",
	snapshots: { on: true, storage: "file:///srv/pool/snapshots", chain: "doc-42", mountController },
});
if (!report.saved) console.error(report.error.code);
