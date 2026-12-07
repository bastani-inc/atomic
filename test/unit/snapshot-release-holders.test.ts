import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { initSnapshotWorktree, prepareSnapshotBase, restoreSnapshot, saveSnapshot } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

/** A system program by its full path in the system folders, never one found through PATH or the current folder. */
function foundSystemProgram(name: string): string | undefined {
	return ["/usr/sbin", "/sbin", "/usr/bin", "/bin"].map((dir) => join(dir, name)).find((path) => existsSync(path));
}

/** {@link foundSystemProgram}, for a program the test needs. */
function systemProgram(name: string): string {
	const found = foundSystemProgram(name);
	if (found === undefined) throw new Error(`${name} isn't in the system folders`);
	return found;
}

const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const sudoProgram = foundSystemProgram("sudo");
const trueProgram = foundSystemProgram("true");
const canMountXfs =
	process.platform === "linux" &&
	xfsRoot !== undefined &&
	((typeof process.getuid === "function" && process.getuid() === 0) ||
		(sudoProgram !== undefined &&
			trueProgram !== undefined &&
			spawnSync(sudoProgram, ["-n", trueProgram], { stdio: "ignore" }).status === 0)) &&
	["mkfs.xfs", "fsfreeze", "unshare"].every((name) => foundSystemProgram(name) !== undefined);
/** A host whose services systemd starts, each in a mount namespace of its own when it asks for one. */
const hasSystemd = canMountXfs && existsSync("/run/systemd/system") && foundSystemProgram("systemd-run") !== undefined;

const IMAGE_BYTES = 512 * 1024 * 1024;

/** Runs a system program as root, and fails the test when it fails. */
function sudo(name: string, ...args: string[]): string {
	const ran = spawnSync(systemProgram("sudo"), ["-n", systemProgram(name), ...args], {
		cwd: "/",
		stdio: ["ignore", "pipe", "pipe"],
	});
	assert.equal(ran.status, 0, `${name} ${args.join(" ")}: ${ran.stderr?.toString()}`);
	return ran.stdout.toString();
}

const cleanups: Array<() => void | Promise<void>> = [];
const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	while (cleanups.length > 0) await cleanups.pop()!();
});

/** One mount from a `/proc/<pid>/mountinfo` table. */
interface MountLine {
	readonly id: string;
	readonly parent: string;
	readonly device: string;
	readonly mountPoint: string;
	readonly shared?: string;
	readonly master?: string;
}

function mountsOf(pid: number | "self"): MountLine[] {
	return readFileSync(`/proc/${pid}/mountinfo`, "utf8")
		.split("\n")
		.filter((line) => line.includes(" - "))
		.map((line) => {
			const fields = line.slice(0, line.indexOf(" - ")).split(" ");
			const group = (kind: string) =>
				fields
					.slice(6)
					.find((field) => field.startsWith(`${kind}:`))
					?.slice(kind.length + 1);
			return {
				id: fields[0]!,
				parent: fields[1]!,
				device: fields[2]!,
				mountPoint: fields[4]!,
				...(group("shared") !== undefined ? { shared: group("shared") } : {}),
				...(group("master") !== undefined ? { master: group("master") } : {}),
			};
		});
}

/** The mount at `mountPoint` in the table of `pid`, with the mount it sits on. */
function mountAt(pid: number | "self", mountPoint: string): { readonly mount: MountLine; readonly parent: MountLine } {
	const table = mountsOf(pid);
	const mount = table.findLast((line) => line.mountPoint === mountPoint);
	assert.ok(mount, `${mountPoint} is mounted in the mount table of ${pid}`);
	const parent = table.find((line) => line.id === mount.parent);
	assert.ok(parent, `the mount ${mountPoint} sits on is in the mount table of ${pid}`);
	return { mount, parent };
}

/** The file a loop device `major:minor` holds, from the kernel's record; `undefined` when it holds none. */
function loopBackingFile(device: string): string | undefined {
	const backing = `/sys/dev/block/${device}/loop/backing_file`;
	if (!existsSync(backing)) return undefined;
	try {
		const size = readFileSync(`/sys/dev/block/${device}/size`, "utf8").trim();
		return size === "0" ? undefined : readFileSync(backing, "utf8").trim();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENODEV" || code === "ENXIO") return undefined;
		throw error;
	}
}

/**
 * A root shell in a mount namespace of its own, made by `unshare --mount --propagation <propagation>`, running `script`
 * with `$1` = `arg`. The script prints one process ID per namespace it keeps, then waits for its input to end: the test
 * ends it by closing that input, so nothing is ever stopped by a remembered process ID.
 */
async function holdNamespace(
	propagation: "shared" | "slave",
	script: string,
	arg: string,
	count = 1,
): Promise<{ readonly pids: readonly number[]; end(): Promise<void> }> {
	const holder: ChildProcess = spawn(
		systemProgram("sudo"),
		[
			"-n",
			systemProgram("unshare"),
			"--mount",
			"--propagation",
			propagation,
			systemProgram("sh"),
			"-c",
			script,
			"sh",
			arg,
		],
		{ cwd: "/", stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" } },
	);
	const ended = new Promise<void>((done) => holder.once("exit", () => done()));
	const end = async () => {
		holder.stdin!.end();
		await ended;
	};
	cleanups.push(end);
	let stderr = "";
	holder.stderr!.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const pids = await new Promise<number[]>((ready, reject) => {
		let out = "";
		holder.stdout!.on("data", (chunk: Buffer) => {
			out += chunk.toString();
			const lines = out.split("\n").filter((line) => /^\d+$/u.test(line));
			if (lines.length >= count) ready(lines.map(Number));
		});
		holder.once("exit", () => reject(new Error(`the namespace holder ended early: ${stderr}`)));
	});
	return { pids, end };
}

/** A machine with its own agent, image and base folders under a fresh folder of the XFS file system. */
async function setUp(prefix: string) {
	const root = mkdtempSync(join(xfsRoot!, prefix));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const storeDir = join(root, "store");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: IMAGE_BYTES,
	};
	const common = { snapshots, agentDir, env: {} };
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		setup: (mountPoint: string) => writeFileSync(join(mountPoint, "README.md"), "base\n"),
		...common,
	});
	const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString(), cacheMaxBytes: 0 });
	stores.push(store);
	const mount = (name: string): string => {
		const path = join(root, name);
		cleanups.push(() => {
			spawnSync(systemProgram("sudo"), ["-n", systemProgram("umount"), path], { stdio: "ignore" });
		});
		return path;
	};
	const wt = mount("wt");
	await initSnapshotWorktree({ cwd: wt, baseId: prepared.base.baseId, chain: "release", ...common });
	writeFileSync(join(wt, "a.txt"), "a\n");
	const first = await saveSnapshot({ cwd: wt, chain: "release", reason: "turn-end", verifyTarget: true, ...common });
	assert.equal(first.saved, true, first.saved ? "" : first.error.message);
	const release = () => saveSnapshot({ cwd: wt, chain: "release", reason: "release", verifyTarget: true, ...common });
	const head = async () => (await store.getHead("release"))?.head.snapshotId;
	/**
	 * Writes a file into the worktree and releases it. Checks that the loop device let go of the image, that the copies
	 * of the worktree's mount in the namespaces of `elsewhere` went with the unmount (before a wake can reuse the
	 * device's number), and that a wake elsewhere gives the file back.
	 */
	const releaseKeepsLateWrite = async (elsewhere: readonly number[]): Promise<void> => {
		const { mount: own } = mountAt("self", wt);
		const image = loopBackingFile(own.device);
		assert.ok(image, `the worktree's device ${own.device} holds its image`);
		const data = randomBytes(256 * 1024);
		writeFileSync(join(wt, "late.bin"), data);
		const released = await release();
		assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		assert.notEqual(loopBackingFile(own.device), image, "the loop device let go of the image");
		// At the worktree's own folder: a test running beside this one may already have its next image on that device.
		for (const pid of elsewhere) {
			assert.ok(
				!mountsOf(pid).some((line) => line.device === own.device && line.mountPoint === wt),
				`the unmount here removed the copy in the namespace of ${pid}`,
			);
		}
		const woken = mount("wt-woken");
		const woke = await restoreSnapshot({ cwd: woken, chain: "release", ...common });
		assert.equal(woke.status, "restored", JSON.stringify(woke));
		assert.ok(readFileSync(join(woken, "late.bin")).equals(data), "the write made just before the release is saved");
	};
	return { root, wt, release, head, releaseKeepsLateWrite };
}

describe.skipIf(!canMountXfs)(
	"a release save while other mount namespaces have the worktree's mount, on real XFS",
	() => {
		test("a namespace whose copy sits on a peer of the worktree's parent mount doesn't stop the release", async () => {
			const t = await setUp("atomic-release-peer-ns-");
			const own = mountAt("self", t.wt);
			assert.ok(own.parent.shared, "the worktree's parent mount is shared");
			const holder = await holdNamespace("shared", "echo $$ && read line", t.wt);
			const copy = mountAt(holder.pids[0]!, t.wt);
			assert.equal(copy.mount.device, own.mount.device);
			assert.equal(copy.parent.shared, own.parent.shared, "the copy's parent mount is a peer of the worktree's");
			await t.releaseKeepsLateWrite(holder.pids);
			await holder.end();
		}, 180_000);

		test("a namespace whose copy sits on a slave of the worktree's parent mount doesn't stop the release", async () => {
			const t = await setUp("atomic-release-slave-ns-");
			const own = mountAt("self", t.wt);
			const holder = await holdNamespace("slave", "echo $$ && read line", t.wt);
			const copy = mountAt(holder.pids[0]!, t.wt);
			assert.equal(copy.parent.master, own.parent.shared, "the copy's parent mount is a slave of the worktree's");
			assert.equal(copy.parent.shared, undefined);
			await t.releaseKeepsLateWrite(holder.pids);
			await holder.end();
		}, 180_000);

		test("a namespace whose copy sits on a slave of another namespace's shared parent mount doesn't stop the release", async () => {
			const t = await setUp("atomic-release-chain-ns-");
			const own = mountAt("self", t.wt);
			// Namespace A makes its copy of the parent mount shared, and namespace B, made from A, is a slave of that: the
			// unmount here reaches B's copy only through A's parent mount. A keeps running while B does, or the kernel would
			// hand B's parent to A's master when A ends.
			const parentMountPoint = own.parent.mountPoint;
			const holder = await holdNamespace(
				"slave",
				`mount --make-shared "$1" && echo $$ && unshare --mount --propagation slave sh -c 'echo $$ && read line'`,
				parentMountPoint,
				2,
			);
			const [a, b] = holder.pids as [number, number];
			const inA = mountAt(a, t.wt);
			const inB = mountAt(b, t.wt);
			assert.equal(inA.parent.master, own.parent.shared, "A's parent mount is a slave of the worktree's");
			assert.ok(inA.parent.shared, "A's parent mount is shared");
			assert.notEqual(inA.parent.shared, own.parent.shared);
			assert.equal(inB.parent.master, inA.parent.shared, "B's parent mount is a slave of A's own peer group");
			await t.releaseKeepsLateWrite([a, b]);
			await holder.end();
		}, 180_000);

		test("a copy covered by one mount at the worktree's own path doesn't stop the release", async () => {
			const t = await setUp("atomic-release-covered-ns-");
			const own = mountAt("self", t.wt);
			// The kernel moves a mount that covers the copy whole onto the copy's parent, and unmounts the copy.
			const holder = await holdNamespace("slave", 'mount -t tmpfs none "$1" && echo $$ && read line', t.wt);
			const table = mountsOf(holder.pids[0]!);
			const copy = table.find((line) => line.device === own.mount.device);
			assert.ok(copy, "the namespace has a copy of the worktree's mount");
			assert.ok(
				table.some((line) => line.parent === copy.id && line.mountPoint === t.wt),
				"a mount covers the copy",
			);
			await t.releaseKeepsLateWrite(holder.pids);
			await holder.end();
		}, 180_000);

		test("a copy with a mount inside it keeps the file system alive: the release refuses, changing nothing, and saves once it ends", async () => {
			const t = await setUp("atomic-release-inner-ns-");
			const before = await t.head();
			mkdirSync(join(t.wt, "sub"));
			const holder = await holdNamespace("slave", 'mount -t tmpfs none "$1/sub" && echo $$ && read line', t.wt);
			const data = randomBytes(64 * 1024);
			writeFileSync(join(t.wt, "late.bin"), data);
			const refused = await t.release();
			assert.equal(refused.saved, false, "an unmount here wouldn't end the file system");
			if (refused.saved) throw new Error("unreachable");
			assert.equal(refused.error.code, "busy");
			assert.equal(refused.error.retryable, true);
			assert.equal(
				refused.error.message,
				`The worktree at "${t.wt}" is also mounted in another mount namespace, held by sh (pid ${holder.pids[0]}), so ` +
					"detaching it here wouldn't end its file system and the save could miss what is written there. Nothing was " +
					"saved and the worktree is still mounted. Stop those programs, then run the command again.",
			);
			assert.ok(readFileSync(join(t.wt, "late.bin")).equals(data), "the worktree is still mounted, its data intact");
			assert.equal(await t.head(), before, "the head didn't move");
			await holder.end();
			const released = await t.release();
			assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		}, 180_000);

		test("a mount of the worktree at another folder of a namespace the unmount reaches still holds it: the release refuses and saves once it ends", async () => {
			const t = await setUp("atomic-release-elsewhere-ns-");
			const before = await t.head();
			const elsewhere = join(t.root, "elsewhere");
			mkdirSync(elsewhere);
			// The unmount here reaches the namespace's copy at the worktree's own folder, never this second mount of it.
			const holder = await holdNamespace(
				"slave",
				'mount --bind "$1/wt" "$1/elsewhere" && echo $$ && read line',
				t.root,
			);
			const data = randomBytes(64 * 1024);
			writeFileSync(join(t.wt, "late.bin"), data);
			const refused = await t.release();
			assert.equal(refused.saved, false, "an unmount here wouldn't end the file system");
			if (refused.saved) throw new Error("unreachable");
			assert.equal(refused.error.code, "busy");
			assert.equal(
				refused.error.message,
				`The worktree at "${t.wt}" is also mounted in another mount namespace, held by sh (pid ${holder.pids[0]}), so ` +
					"detaching it here wouldn't end its file system and the save could miss what is written there. Nothing was " +
					"saved and the worktree is still mounted. Stop those programs, then run the command again.",
			);
			assert.ok(readFileSync(join(t.wt, "late.bin")).equals(data), "the worktree is still mounted, its data intact");
			assert.equal(await t.head(), before, "the head didn't move");
			await holder.end();
			const released = await t.release();
			assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		}, 180_000);

		test("a copy a program works in makes the unmount busy: the release refuses, the worktree stays mounted, and saves once it ends", async () => {
			const t = await setUp("atomic-release-busy-ns-");
			const before = await t.head();
			const holder = await holdNamespace("slave", 'cd "$1" && echo $$ && read line', t.wt);
			writeFileSync(join(t.wt, "late.txt"), "late\n");
			const refused = await t.release();
			assert.equal(refused.saved, false, "the copy is busy, so the unmount fails");
			if (refused.saved) throw new Error("unreachable");
			assert.equal(refused.error.code, "busy");
			assert.ok(
				refused.error.message.startsWith(`Cannot unmount "${t.wt}" because it is busy.`),
				refused.error.message,
			);
			assert.ok(
				refused.error.message.endsWith(
					" Change directory outside the worktree, close running processes inside it, and retry.",
				),
				refused.error.message,
			);
			assert.equal(readFileSync(join(t.wt, "late.txt"), "utf8"), "late\n", "the worktree is still mounted");
			assert.equal(await t.head(), before, "the head didn't move");
			await holder.end();
			const released = await t.release();
			assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		}, 180_000);

		describe.skipIf(!hasSystemd)("a systemd service with a private /tmp and a read-only system", () => {
			async function startService(): Promise<number> {
				const unit = `atomic-release-test-${randomBytes(6).toString("hex")}`;
				sudo(
					"systemd-run",
					`--unit=${unit}`,
					"--collect",
					"--quiet",
					"--property=PrivateTmp=yes",
					"--property=ProtectSystem=strict",
					systemProgram("sleep"),
					"600",
				);
				cleanups.push(() => {
					spawnSync(systemProgram("sudo"), ["-n", systemProgram("systemctl"), "stop", unit], { stdio: "ignore" });
				});
				const pid = Number(sudo("systemctl", "show", "--property=MainPID", "--value", unit).trim());
				assert.ok(pid > 0, `${unit} runs`);
				// systemd builds the service's mount namespace in the process it forked, before it runs the program: until
				// then that process's mount table is only part way there.
				const deadline = performance.now() + 10_000;
				while (readFileSync(`/proc/${pid}/comm`, "utf8").trim() !== "sleep") {
					assert.ok(performance.now() < deadline, `${unit} runs sleep within 10 s`);
					await new Promise((done) => setTimeout(done, 20));
				}
				return pid;
			}

			test("started while the worktree is mounted, doesn't stop the release", async () => {
				const t = await setUp("atomic-release-service-after-");
				const pid = await startService();
				const own = mountAt("self", t.wt);
				assert.equal(mountAt(pid, t.wt).mount.device, own.mount.device, "the service has a copy of the worktree");
				await t.releaseKeepsLateWrite([pid]);
			}, 180_000);

			test("started before the worktree was mounted, doesn't stop the release", async () => {
				const pid = await startService();
				const t = await setUp("atomic-release-service-before-");
				const own = mountAt("self", t.wt);
				assert.equal(
					mountAt(pid, t.wt).mount.device,
					own.mount.device,
					"the mount reached the service's namespace",
				);
				await t.releaseKeepsLateWrite([pid]);
			}, 180_000);
		});
	},
);
