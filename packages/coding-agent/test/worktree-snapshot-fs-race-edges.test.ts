import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { GitSandbox } from "../../../test/helpers/worktree-snapshot.js";
import { MemorySnapshotBlobStore } from "../src/core/worktree-snapshot/blob-store.js";
import { captureWorktreeSnapshot } from "../src/core/worktree-snapshot/capture.js";
import { removeRestoredWorktree, restoreWorktree } from "../src/core/worktree-snapshot/restore.js";
import { DEFAULT_WORKTREE_SNAPSHOT_SETTINGS } from "../src/core/worktree-snapshot/settings.js";
import type { WorktreeRestoreWarning } from "../src/core/worktree-snapshot/types.js";

const mockState = vi.hoisted(() => ({
	forceDtUnknownUnder: undefined as string | undefined,
	dtUnknownCalls: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	// Simulate platforms without kernel O_NOFOLLOW (e.g. Windows) so post-open lstat guards execute on Linux.
	return { ...actual, constants: { ...actual.constants, O_NOFOLLOW: 0 } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readdir: (async (...args: Parameters<typeof actual.readdir>) => {
			const entries = await actual.readdir(...args);
			const prefix = mockState.forceDtUnknownUnder;
			if (!prefix || !String(args[0]).startsWith(prefix)) return entries;
			if (!Array.isArray(entries) || entries.length === 0 || typeof entries[0] === "string") return entries;
			mockState.dtUnknownCalls += 1;
			return entries.map((entry) => ({
				name: entry.name,
				parentPath: entry.parentPath,
				path: entry.path,
				isFile: () => false,
				isDirectory: () => false,
				isSymbolicLink: () => false,
				isBlockDevice: () => false,
				isCharacterDevice: () => false,
				isFIFO: () => false,
				isSocket: () => false,
			}));
		}) as typeof actual.readdir,
	};
});

afterEach(() => {
	mockState.forceDtUnknownUnder = undefined;
	mockState.dtUnknownCalls = 0;
});

const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";

test.skipIf(process.platform === "win32")(
	"inspectRestoredContent sweeps matching files, nested directories, and symlinks when readdir returns DT_UNKNOWN, and retains unexpected files",
	async () => {
		const sandbox = new GitSandbox();
		try {
			const { clone } = await sandbox.remoteWithClone("repo");
			mkdirSync(join(clone, "nested"), { recursive: true });
			writeFileSync(join(clone, "nested", "kept.txt"), "hello\n");
			symlinkSync("nested/kept.txt", join(clone, "shortcut"));
			await sandbox.git(clone, "add", ".");
			await sandbox.git(clone, "commit", "-q", "-m", "add nested and symlink");
			const head = await sandbox.git(clone, "rev-parse", "HEAD");
			const tree = await sandbox.git(clone, "rev-parse", "HEAD^{tree}");
			await sandbox.git(clone, "push", "-q", "origin", "HEAD");

			const blobs = new MemorySnapshotBlobStore();
			const captured = await captureWorktreeSnapshot(clone, {
				blobs,
				settings: DEFAULT_WORKTREE_SNAPSHOT_SETTINGS,
			});
			if (captured.status !== "captured") throw new Error(captured.status);

			const storeDir = sandbox.path("host");
			const first = await restoreWorktree(captured.snapshot, { blobs, storeDir });
			assert.equal(readFileSync(join(first.path, "nested", "kept.txt"), "utf8"), "hello\n");

			// Discover the shared bare store created by the first restore.
			const repoDir = join(storeDir, "repositories");
			const storeName = readdirSync(repoDir).find((name) => name.endsWith(".git"))!;
			const store = join(repoDir, storeName);

			const makeStaleStaging = async (label: string, extraFile?: string): Promise<string> => {
				const id = randomUUID();
				const staging = join(storeDir, "worktrees", `.s-${id.replaceAll("-", "").slice(0, 12)}`);
				const target = join(storeDir, "worktrees", `final-${label}`);
				await sandbox.git(sandbox.root, "--git-dir", store, "worktree", "add", "-q", "--detach", staging, head);
				if (extraFile) writeFileSync(join(staging, extraFile), "user data\n");
				const recordsDir = join(storeDir, "restores");
				mkdirSync(recordsDir, { recursive: true });
				const record = join(recordsDir, `${id}.json`);
				writeFileSync(record, JSON.stringify({ store, staging, target, tree, createdTarget: true }));
				return staging;
			};

			const cleanStaging = await makeStaleStaging("clean");
			const dirtyStaging = await makeStaleStaging("dirty", "untracked.txt");

			mockState.forceDtUnknownUnder = join(storeDir, "worktrees");
			const warnings: WorktreeRestoreWarning[] = [];
			await removeRestoredWorktree(sandbox.path("nothing-to-remove"), {
				storeDir,
				onWarning: (warning) => warnings.push(warning),
			});

			assert.ok(mockState.dtUnknownCalls > 0, "DT_UNKNOWN readdir fallback must have been exercised");
			assert.equal(existsSync(cleanStaging), false, "matching DT_UNKNOWN staging tree should be swept");
			assert.deepEqual(warnings, [{ code: "stale-restore-retained", path: dirtyStaging, kind: "worktree" }]);
			assert.equal(readFileSync(join(dirtyStaging, "untracked.txt"), "utf8"), "user data\n");
		} finally {
			sandbox.dispose();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"without kernel O_NOFOLLOW, LFS pointer detection leaves both valid and dangling symlinks alone",
	async () => {
		const sandbox = new GitSandbox();
		try {
			const { clone } = await sandbox.remoteWithClone("lfs-repo");
			writeFileSync(join(clone, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
			const pointer = `${LFS_POINTER_PREFIX}\noid sha256:${"a".repeat(64)}\nsize 42\n`;
			writeFileSync(join(clone, "real-pointer.txt"), pointer);
			symlinkSync("real-pointer.txt", join(clone, "valid-link.bin"));
			symlinkSync("missing-target", join(clone, "dangling-link.bin"));
			await sandbox.git(clone, "add", ".gitattributes", "real-pointer.txt", "valid-link.bin", "dangling-link.bin");
			await sandbox.git(clone, "commit", "-q", "-m", "add lfs links");
			await sandbox.git(clone, "push", "-q", "origin", "HEAD");

			const blobs = new MemorySnapshotBlobStore();
			const captured = await captureWorktreeSnapshot(clone, {
				blobs,
				settings: DEFAULT_WORKTREE_SNAPSHOT_SETTINGS,
			});
			if (captured.status !== "captured") throw new Error(captured.status);

			const warnings: string[] = [];
			const restored = await restoreWorktree(captured.snapshot, {
				blobs,
				storeDir: sandbox.path("host"),
				onWarning: (w) => warnings.push(w.code),
			});
			assert.equal(readlinkSync(join(restored.path, "valid-link.bin")), "real-pointer.txt");
			assert.equal(readlinkSync(join(restored.path, "dangling-link.bin")), "missing-target");
			assert.equal(
				warnings.includes("lfs-objects-unavailable"),
				false,
				"symlinks must never be treated as unresolved LFS pointers when O_NOFOLLOW is unavailable",
			);
		} finally {
			sandbox.dispose();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"without kernel O_NOFOLLOW, stale staging sweep refuses symlinks planted in place of .git or a restored file",
	async () => {
		const sandbox = new GitSandbox();
		try {
			const { clone } = await sandbox.remoteWithClone("symlink-guard-repo");
			writeFileSync(join(clone, "README.md"), "expected\n");
			await sandbox.git(clone, "add", "README.md");
			await sandbox.git(clone, "commit", "-q", "-m", "readme");
			const head = await sandbox.git(clone, "rev-parse", "HEAD");
			const tree = await sandbox.git(clone, "rev-parse", "HEAD^{tree}");
			await sandbox.git(clone, "push", "-q", "origin", "HEAD");

			const blobs = new MemorySnapshotBlobStore();
			const captured = await captureWorktreeSnapshot(clone, {
				blobs,
				settings: DEFAULT_WORKTREE_SNAPSHOT_SETTINGS,
			});
			if (captured.status !== "captured") throw new Error(captured.status);

			const storeDir = sandbox.path("host");
			await restoreWorktree(captured.snapshot, { blobs, storeDir });
			const repoDir = join(storeDir, "repositories");
			const store = join(repoDir, readdirSync(repoDir).find((name) => name.endsWith(".git"))!);

			const id = randomUUID();
			const staging = join(storeDir, "worktrees", `.s-${id.replaceAll("-", "").slice(0, 12)}`);
			const target = join(storeDir, "worktrees", "final-symlink-guard");
			await sandbox.git(sandbox.root, "--git-dir", store, "worktree", "add", "-q", "--detach", staging, head);

			const externalGitFile = sandbox.path("external-git-link");
			writeFileSync(externalGitFile, readFileSync(join(staging, ".git"), "utf8"));
			rmSync(join(staging, ".git"));
			symlinkSync(externalGitFile, join(staging, ".git"));

			const recordsDir = join(storeDir, "restores");
			mkdirSync(recordsDir, { recursive: true });
			writeFileSync(
				join(recordsDir, `${id}.json`),
				JSON.stringify({ store, staging, target, tree, createdTarget: true }),
			);

			mockState.forceDtUnknownUnder = join(storeDir, "worktrees");
			const warnings: WorktreeRestoreWarning[] = [];
			await removeRestoredWorktree(sandbox.path("nothing-to-remove"), {
				storeDir,
				onWarning: (warning) => warnings.push(warning),
			});

			assert.deepEqual(warnings, [{ code: "stale-restore-retained", path: staging, kind: "worktree" }]);
			assert.equal(existsSync(staging), true, "staging with symlinked .git must be retained");
			assert.equal(existsSync(externalGitFile), true, "external symlink target must remain untouched");
		} finally {
			sandbox.dispose();
		}
	},
);
