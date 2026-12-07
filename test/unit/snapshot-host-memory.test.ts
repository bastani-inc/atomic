import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	restoreSnapshotInternal,
	rollbackSnapshotInternal,
	saveSnapshotInternal,
	toSnapshotError,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { makeMemoryFilesFolder, memoryFilesRoot, removeMemoryFilesFolders } from "../helpers/memory-files-folder.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { type StandInMountHelperOptions, startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	removeSnapshotSandboxes();
	removeMemoryFilesFolders();
});

const CHAIN = "host-memory";
const RECORD = { v: 1, keyId: "0123456789abcdef", payload: "eyJnIjoxfQ", signature: "c2ln" };
const MiB = 1024 * 1024;

/**
 * The stand-in helper's clone and memory files (`*.helper-N`, `*.ckpt-N` under `host`'s sandbox or memory files folder)
 * that a descriptor of this process still names: what an answer handed over and nothing closed.
 */
function openHelperFiles(host: VmHost): string[] {
	const roots = [host.sandbox.root, host.memoryFiles];
	return readdirSync("/proc/self/fd")
		.map((fd) => {
			try {
				return readlinkSync(join("/proc/self/fd", fd));
			} catch {
				return "";
			}
		})
		.filter(
			(target) =>
				roots.some((root) => target.startsWith(root)) && /\.(helper|ckpt)-\d+( \(deleted\))?$/u.test(target),
		);
}

function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)).split("\\").join("/"))
		.sort();
}

function keyFile(dir: string, name: string): string {
	const path = join(dir, name);
	const bytes = Buffer.alloc(32);
	for (let i = 0; i < 32; i++) bytes[i] = Math.floor(Math.random() * 256);
	writeFileSync(path, bytes.toString("hex"), { mode: 0o600 });
	return path;
}

/** A pool host whose mount helper keeps a worktree of chain `CHAIN` at generation 0 in slot `planner-1`. */
async function vmHost(sleepAnswer?: StandInMountHelperOptions["sleepAnswer"]) {
	const sandbox = createSnapshotSandbox("atomic-host-memory-");
	const prepared = await prepareTestBase(sandbox, createMockMount().controller);
	const images = join(sandbox.root, "helper-images");
	const slots = join(sandbox.root, "slots");
	mkdirSync(images);
	mkdirSync(slots);
	const memoryFiles = makeMemoryFilesFolder("atomic-helper-memory-");
	const helper = await startStandInMountHelper({
		root: sandbox.root,
		memoryFiles,
		images,
		slots,
		makeSlots: false,
		...(sleepAnswer !== undefined ? { sleepAnswer } : {}),
		onCleanup: (cleanup) => cleanups.push(cleanup),
	});
	const common = {
		snapshots: {
			on: true,
			storage: sandbox.storeUrl,
			baseCacheDir: sandbox.baseCacheDir,
			imageDir: sandbox.imageDir,
			imageSizeBytes: IMAGE_BYTES,
			compression: "zstd" as const,
			mountHelper: helper.path,
			mountHelperImageDir: images,
			mountHelperSlotDir: slots,
		},
		agentDir: sandbox.agentDir,
		env: {},
	};
	await initSnapshotWorktree({
		cwd: join(slots, "planner-1.root"),
		baseId: prepared.base.baseId,
		chain: CHAIN,
		imagePath: join(images, "planner-1.img"),
		expect: RECORD,
		expectGeneration: 0,
		...common,
	});
	return {
		sandbox,
		memoryFiles,
		helper,
		common,
		key: keyFile(sandbox.root, "memory.key"),
		slot: (name: string) => join(slots, `${name}.root`),
		image: (name: string) => join(images, `${name}.img`),
	};
}

type VmHost = Awaited<ReturnType<typeof vmHost>>;

function sleepSave(host: VmHost, extra: object = {}) {
	return saveSnapshotInternal({
		cwd: host.slot("planner-1"),
		chain: CHAIN,
		turn: "turn-1",
		memory: { keyFile: host.key },
		...host.common,
		...extra,
	});
}

async function headOf(host: VmHost) {
	return (await listSnapshots({ cwd: host.slot("planner-1"), chain: CHAIN, ...host.common })).head;
}

function manifestOf(host: VmHost, snapshotId: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(host.sandbox.storeDir, "manifests", `${snapshotId}.json`), "utf8")) as Record<
		string,
		unknown
	>;
}

/** The memory the stand-in helper hands over as the machine sleeps, as independent literals. */
function expectedMemoryRanges(): Buffer {
	const bytes = Buffer.alloc(16 * MiB);
	bytes.fill(0x5a, 2 * MiB, 2 * MiB + 65536);
	return bytes;
}

// The helper's memory files need tmpfs, ext4 or XFS (memoryFilesRoot): where there is none, as in an overlayfs
// container, these skip.
describe.skipIf(memoryFilesRoot === undefined)("a host sleep save and a wake with its memory", () => {
	test("asks the helper for the sleeping machine's memory, publishes a generation naming it, and a wake writes it back", async () => {
		const host = await vmHost();
		writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
		const saved = await sleepSave(host);
		if (!saved.saved) throw saved.error;
		assert.equal(saved.generation, 1);
		const checkpoint = host.helper.requests.find((request) => request.op === "checkpoint");
		assert.equal(checkpoint?.sleep, true);
		const memory = saved.memory;
		assert.ok(memory !== undefined);
		assert.match(memory.snapshotId, /^mem-[0-9a-f]{32}$/u);
		assert.deepEqual(
			memory.files.map((file) => [file.name, file.bytes]),
			[
				["memory-ranges", 16 * MiB],
				["state.json", 10],
				["config.json", 13],
			],
		);
		assert.deepEqual(manifestOf(host, saved.snapshotId).memory, {
			snapshotId: memory.snapshotId,
			keyId: memory.keyId,
		});

		const into = join(host.sandbox.root, "helper-images", "planner-2.memory");
		const restored = await restoreSnapshotInternal({
			cwd: host.slot("planner-2"),
			chain: CHAIN,
			imagePath: host.image("planner-2"),
			expect: RECORD,
			expectGeneration: 1,
			memory: { into, keyFile: host.key, snapshotId: memory.snapshotId },
			...host.common,
		});
		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		if (restored.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(restored.memory, memory);
		assert.deepEqual(readFileSync(join(into, "memory-ranges")), expectedMemoryRanges());
		assert.equal(readFileSync(join(into, "state.json"), "utf8"), '{"cpus":2}');
		assert.equal(readFileSync(join(into, "config.json"), "utf8"), '{"memory":16}');
		// The holes stayed holes: only the 64 KiB of data takes space.
		assert.ok(statSync(join(into, "memory-ranges")).blocks * 512 < MiB);
	});

	test("a wake that attaches the disk to the machine writes its memory first, where the helper starts the machine from", async () => {
		const host = await vmHost();
		writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
		const saved = await sleepSave(host);
		if (!saved.saved) throw saved.error;
		const memory = saved.memory;
		assert.ok(memory !== undefined);
		host.helper.clear();

		const into = join(host.sandbox.root, "helper-images", "vm-2.memory");
		const restored = await restoreSnapshotInternal({
			cwd: host.sandbox.root,
			chain: CHAIN,
			imagePath: host.image("vm-2"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			memory: { into, keyFile: host.key, snapshotId: memory.snapshotId },
			...host.common,
		});
		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		if (restored.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(restored.memory, memory);
		// The helper found the memory in place when it attached the disk.
		assert.deepEqual(restored.attachedDisk, { resumesFromMemory: true });
		assert.deepEqual(
			host.helper.requests.filter((request) => request.op === "attach-disk").map((request) => request.imageId),
			["vm-2"],
		);
		assert.deepEqual(readFileSync(join(into, "memory-ranges")), expectedMemoryRanges());
		assert.equal(readFileSync(join(into, "state.json"), "utf8"), '{"cpus":2}');
	});

	test("a wake whose attach-disk answer is lost keeps the memory folder it wrote; one the helper refuses removes it", async () => {
		const host = await vmHost();
		writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
		const saved = await sleepSave(host);
		if (!saved.saved) throw saved.error;
		const memory = saved.memory;
		assert.ok(memory !== undefined);
		const wake = (name: string) =>
			restoreSnapshotInternal({
				cwd: host.sandbox.root,
				chain: CHAIN,
				imagePath: host.image(name),
				attachDisk: true,
				expect: RECORD,
				expectGeneration: 1,
				memory: { into: join(host.sandbox.root, "helper-images", `${name}.memory`), keyFile: host.key },
				...host.common,
			}).then(
				(report) => report,
				(error: unknown) => error,
			);

		// The helper may have started the machine from the folder: Atomic can't tell, so the folder stays.
		host.helper.garble("attach-disk");
		const lost = await wake("vm-lost");
		assert.deepEqual(
			readFileSync(join(host.sandbox.root, "helper-images", "vm-lost.memory", "state.json"), "utf8"),
			'{"cpus":2}',
		);
		// The error names the folder with what it kept, and the host moves it aside with the image before a retry.
		assert.ok(isSnapshotError(lost), String(lost));
		assert.match(lost.message, /, the memory folder ".*vm-lost\.memory" and its record of the restore/u);
		assert.match(lost.message, /Then move ".*vm-lost\.img" and ".*vm-lost\.memory" somewhere else to keep them/u);

		// A refusal says the helper did nothing: the folder goes.
		host.helper.refuse("attach-disk", "attached", "The disk is still attached.");
		await wake("vm-refused");
		assert.equal(existsSync(join(host.sandbox.root, "helper-images", "vm-refused.memory")), false);
	});

	test("a wake that fails after the helper attached the disk keeps the memory folder: nothing detached the disk", async () => {
		const host = await vmHost();
		writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
		const saved = await sleepSave(host);
		if (!saved.saved) throw saved.error;
		// The restore's record of which worktree a folder holds can't be written, a step after the attach.
		const mountsIndex = join(host.common.snapshots.imageDir, "mounts.json");
		rmSync(mountsIndex, { force: true });
		mkdirSync(mountsIndex);
		host.helper.clear();
		const into = join(host.sandbox.root, "helper-images", "vm-attached.memory");
		const outcome = await restoreSnapshotInternal({
			cwd: host.sandbox.root,
			chain: CHAIN,
			imagePath: host.image("vm-attached"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			memory: { into, keyFile: host.key },
			...host.common,
		}).then(
			(report) => report,
			(error: unknown) => error,
		);
		assert.ok(
			outcome instanceof Error || (outcome as { status?: string }).status === "conversation-only",
			String(outcome),
		);
		assert.deepEqual(host.helper.ops, ["image-digest", "attach-disk"]);
		assert.equal(readFileSync(join(into, "state.json"), "utf8"), '{"cpus":2}');
	});

	test("a wake whose memory folder still holds an older image refuses, keeps that folder as it was and attaches nothing", async () => {
		const host = await vmHost();
		writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
		const saved = await sleepSave(host);
		if (!saved.saved) throw saved.error;
		host.helper.clear();
		// attach-disk doesn't name the memory image, so the folder the helper starts the machine from is what binds them:
		// one left from an older wake must not be taken for the image this wake restores.
		const into = join(host.sandbox.root, "helper-images", "vm-2.memory");
		mkdirSync(into, { mode: 0o700 });
		for (const name of ["memory-ranges", "state.json", "config.json"])
			writeFileSync(join(into, name), `older ${name}`);

		const error = refusalOf(
			await restoreSnapshotInternal({
				cwd: host.sandbox.root,
				chain: CHAIN,
				imagePath: host.image("vm-2"),
				attachDisk: true,
				expect: RECORD,
				expectGeneration: 1,
				memory: { into, keyFile: host.key },
				...host.common,
			}),
		);
		assert.match(error?.message ?? "", /--memory-into ".*vm-2\.memory" already exists; it must be a new folder/u);
		assert.equal(readFileSync(join(into, "state.json"), "utf8"), "older state.json");
		assert.equal(existsSync(host.image("vm-2")), false);
		assert.ok(!host.helper.ops.includes("attach-disk"), host.helper.ops.join(", "));
	});

	for (const [answer, why] of [
		["not-terminal", /without marking it as the machine's last before it sleeps/u],
		["loose", /without an attestation whose payload is a JSON object/u],
		["two-files", /with 2 memory files instead of 3/u],
		["wrong-length", /"memory-ranges" is 16777216 bytes long, but the helper's answer says 16781312/u],
		["wrong-config-length", /"config\.json" is 13 bytes long, but the helper's answer says 14/u],
		["no-config-length", /without the length of "config\.json" in its attestation/u],
		["surplus-fds", /answered checkpoint with more than 4 file descriptors/u],
	] as const) {
		test(`a sleep checkpoint answered ${answer} publishes nothing: no head move, no object`, async () => {
			const host = await vmHost(answer);
			const before = await headOf(host);
			const storeBefore = filesUnder(host.sandbox.storeDir);
			writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
			const saved = await sleepSave(host);
			assert.equal(saved.saved, false);
			if (saved.saved) throw new Error("unreachable");
			assert.equal(saved.error.code, "io");
			if (answer === "surplus-fds") assert.equal(saved.error.retryable, false);
			assert.match(saved.error.message, why);
			assert.deepEqual(await headOf(host), before);
			assert.deepEqual(filesUnder(host.sandbox.storeDir), storeBefore);
			// The helper's copy was given back, and no descriptor the answer brought is left open.
			assert.ok(host.helper.ops.includes("release"), host.helper.ops.join(", "));
			assert.deepEqual(openHelperFiles(host), []);
		});
	}

	test("a sleep checkpoint answered with something other than a JSON object closes every descriptor that came with it", async () => {
		const host = await vmHost("null-reply");
		writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
		const before = await headOf(host);
		const error = await sleepSave(host).then(
			(saved) => (saved.saved ? assert.fail("saved") : saved.error),
			(thrown: unknown) => toSnapshotError(thrown),
		);
		assert.equal(error.code, "corrupt");
		assert.match(error.message, /returned an answer that isn't a JSON object/u);
		assert.deepEqual(await headOf(host), before);
		assert.deepEqual(openHelperFiles(host), []);
	});

	test("refuses a sleep save without a mount helper, before anything is paused", async () => {
		const sandbox = createSnapshotSandbox("atomic-host-memory-");
		const saved = await saveSnapshotInternal({
			cwd: sandbox.mount("a"),
			chain: CHAIN,
			memory: { keyFile: keyFile(sandbox.root, "memory.key") },
			snapshots: { on: true, storage: sandbox.storeUrl, imageDir: sandbox.imageDir },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.equal(saved.saved, false);
		if (saved.saved) throw new Error("unreachable");
		assert.equal(saved.error.code, "invalid-setting");
		assert.match(saved.error.message, /takes the virtual machine's memory from the mount helper's checkpoint/u);
	});

	/** The error a restore refused with: a host restore reports it as conversation-only, as every refusal. */
	function refusalOf(report: Awaited<ReturnType<typeof restoreSnapshotInternal>>) {
		assert.equal(report.status, "conversation-only");
		return report.status === "conversation-only" ? report.error : undefined;
	}

	test("refuses a wake of a generation without a memory image, writing no memory folder and attaching nothing", async () => {
		const host = await vmHost();
		writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), chain: CHAIN, ...host.common });
		if (!saved.saved) throw saved.error;
		host.helper.clear();
		const into = join(host.sandbox.root, "woken.memory");
		const error = refusalOf(
			await restoreSnapshotInternal({
				cwd: host.slot("planner-2"),
				chain: CHAIN,
				imagePath: host.image("planner-2"),
				expect: RECORD,
				expectGeneration: 1,
				memory: { into, keyFile: host.key },
				...host.common,
			}),
		);
		assert.equal(error?.code, "memory-missing");
		assert.match(error?.message ?? "", /Generation 1 of chain "host-memory" has no memory image/u);
		assert.equal(existsSync(into), false);
		assert.equal(existsSync(host.image("planner-2")), false);
		assert.ok(!host.helper.ops.includes("attach"), host.helper.ops.join(", "));
	});

	test("refuses a memory image other than the expected one, and one under another key, before the disk is touched", async () => {
		const host = await vmHost();
		const saved = await sleepSave(host);
		if (!saved.saved) throw saved.error;
		host.helper.clear();
		const into = join(host.sandbox.root, "woken.memory");
		for (const attempt of [
			{ keyFile: host.key, snapshotId: `mem-${"0".repeat(32)}`, code: "memory-missing", why: /names memory image/u },
			{ keyFile: keyFile(host.sandbox.root, "other.key"), code: "invalid-setting", why: /written under key ID/u },
		]) {
			const error = refusalOf(
				await restoreSnapshotInternal({
					cwd: host.slot("planner-2"),
					chain: CHAIN,
					imagePath: host.image("planner-2"),
					expect: RECORD,
					expectGeneration: 1,
					memory: {
						into,
						keyFile: attempt.keyFile,
						...(attempt.snapshotId !== undefined ? { snapshotId: attempt.snapshotId } : {}),
					},
					...host.common,
				}),
			);
			assert.equal(error?.code, attempt.code);
			assert.match(error?.message ?? "", attempt.why);
			assert.equal(existsSync(into), false);
			assert.equal(existsSync(host.image("planner-2")), false);
			assert.ok(!host.helper.ops.includes("attach"), host.helper.ops.join(", "));
		}
	});

	test("a retry that reaches another generation keeps no memory written for the first, even under the same image ID", async () => {
		const host = await vmHost();
		writeImageBlock(host.image("planner-1"), BLOCK * 6, 0xbb);
		const gen1 = await sleepSave(host);
		if (!gen1.saved) throw gen1.error;
		const store = host.sandbox.storeDir;
		const headPath = join(store, "heads", `${CHAIN}.json`);
		const gen1Head = readFileSync(headPath);
		writeImageBlock(host.image("planner-1"), BLOCK * 9, 0xcc);
		const gen2 = await saveSnapshotInternal({ cwd: host.slot("planner-1"), chain: CHAIN, ...host.common });
		if (!gen2.saved) throw gen2.error;
		// Generation 2 is made to name generation 1's memory image, and the head is put back at generation 1.
		const gen2ManifestPath = join(store, "manifests", `${gen2.snapshotId}.json`);
		const crafted = Buffer.from(
			JSON.stringify({ ...manifestOf(host, gen2.snapshotId), memory: manifestOf(host, gen1.snapshotId).memory }),
		);
		writeFileSync(gen2ManifestPath, crafted);
		const gen2Head = {
			...(JSON.parse(readFileSync(headPath, "utf8")) as object),
			manifestSha256: createHash("sha256").update(crafted).digest("hex"),
		};
		writeFileSync(headPath, gen1Head);
		const chunksOf = (snapshotId: string) =>
			(manifestOf(host, snapshotId).diff as { chunks: { dataKey: string }[] }).chunks.map((chunk) => chunk.dataKey);
		const gen2Chunks = new Set(chunksOf(gen2.snapshotId));
		const gen1Only = chunksOf(gen1.snapshotId).filter((key) => !gen2Chunks.has(key));
		assert.ok(gen1Only.length > 0);
		// Once the memory is written and generation 1's changes are being fetched, they're gone and the head is generation 2.
		let moved = false;
		const into = join(host.sandbox.root, "woken.memory");
		const error = await restoreSnapshotInternal({
			cwd: host.slot("planner-2"),
			chain: CHAIN,
			imagePath: host.image("planner-2"),
			expect: RECORD,
			memory: { into, keyFile: host.key },
			onProgress: (progress) => {
				if (moved || progress.phase !== "diff-download") return;
				moved = true;
				for (const key of gen1Only) rmSync(join(store, key));
				writeFileSync(headPath, JSON.stringify(gen2Head));
			},
			...host.common,
		}).then(
			(report) => assert.fail(`restored as ${report.status}`),
			(thrown: unknown) => toSnapshotError(thrown),
		);
		assert.ok(moved);
		assert.equal(error.code, "corrupt");
		assert.match(error.message, /saved with generation 1 .* not the generation being restored/u);
		assert.equal(existsSync(into), false);
	});

	test("a rollback to a generation with a memory image makes a generation that names none", async () => {
		const host = await vmHost();
		const withMemory = await sleepSave(host);
		if (!withMemory.saved) throw withMemory.error;
		writeImageBlock(host.image("planner-1"), BLOCK * 9, 0xcc);
		const gen2 = await saveSnapshotInternal({ cwd: host.slot("planner-1"), chain: CHAIN, ...host.common });
		if (!gen2.saved) throw gen2.error;
		const rolled = await rollbackSnapshotInternal({
			cwd: host.slot("planner-1"),
			chain: CHAIN,
			generation: withMemory.generation,
			force: true,
			...host.common,
		});
		assert.equal(rolled.status, "restored", rolled.status === "conversation-only" ? rolled.message : "");
		const head = await headOf(host);
		assert.equal(head?.generation, 3);
		assert.equal(manifestOf(host, head!.snapshotId).memory, undefined);
	});
});
