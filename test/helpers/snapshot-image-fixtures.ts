import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	prepareSnapshotBase,
	type SnapshotMountContext,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	CHANGE_TIME_MARGIN_MS,
	readClock,
	readWorktreeListing,
} from "../../packages/coding-agent/src/core/snapshots/worktree-changes.js";

export const IMAGE_BYTES = 16 * 1024 * 1024;
export const BLOCK = 4096;

/**
 * What a checkpoint hands over for an image copy at `clonePath`, as this platform's controllers do: an open read-only
 * descriptor on Linux and macOS, and the copy's path on Windows, where no descriptor passes between processes.
 */
export function checkpointOfCopy(clonePath: string): {
	readonly fd?: number;
	readonly clonePath?: string;
	readonly handle: { readonly fd?: number; readonly clonePath: string };
} {
	if (process.platform === "win32") return { clonePath, handle: { clonePath } };
	const fd = openSync(clonePath, "r");
	return { fd, handle: { fd, clonePath } };
}

/** Closes and removes what `checkpointOfCopy` handed over. */
export function releaseCheckpointCopy(handle: unknown): void {
	const h = handle as { fd?: number; clonePath?: string } | undefined;
	if (h?.fd !== undefined) {
		try {
			closeSync(h.fd);
		} catch {}
	}
	if (h?.clonePath) rmSync(h.clonePath, { force: true });
}

export interface SnapshotSandbox {
	readonly root: string;
	readonly storeDir: string;
	readonly storeUrl: string;
	readonly agentDir: string;
	readonly baseCacheDir: string;
	readonly imageDir: string;
	mount(name: string): string;
}

const sandboxes: string[] = [];

export function createSnapshotSandbox(prefix = "atomic-snap-"): SnapshotSandbox {
	const root = mkdtempSync(join(tmpdir(), prefix));
	sandboxes.push(root);
	const storeDir = join(root, "store");
	const agentDir = join(root, "agent");
	mkdirSync(storeDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	return {
		root,
		storeDir,
		storeUrl: pathToFileURL(storeDir).toString(),
		agentDir,
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		mount: (name) => join(root, `mnt-${name}`),
	};
}

/**
 * Makes `folder` older than a restore about to mount a stand-in image there, as the root of a real mounted image is,
 * so the restore records a listing of the worktree's files. A folder the stand-in makes as it mounts is newer than the
 * restore's clock reading, and Atomic records no listing of it.
 */
export async function mountFolderOlderThanRestore(folder: string): Promise<void> {
	mkdirSync(folder, { recursive: true });
	await new Promise((resolve) => setTimeout(resolve, CHANGE_TIME_MARGIN_MS + 50));
}

/**
 * Records in the worktree's chain marker the list of the files mounted at `mountPoint` now, as a save of Atomic's own
 * mount does. A stand-in for a host's controller records none (Atomic never reads a host's image), and an explicit restore
 * over a worktree with no record of its files refuses; this stands in for a worktree whose files Atomic has a record of.
 */
export async function recordFilesOf(stateDir: string, mountPoint: string): Promise<void> {
	const markerPath = join(stateDir, "chain.json");
	const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
	const { digest } = await readWorktreeListing(mountPoint);
	const { backgroundListing: _background, ...rest } = marker;
	writeFileSync(
		markerPath,
		JSON.stringify({
			...rest,
			worktreeListingDigest: digest,
			worktreeListingFixedAt: await readClock(),
			// And the content digest a stand-in host gives for the image (see createMockMount), as after a save that left
			// it detached.
			imageDigest: sha256OfFile(String(marker.imagePath)),
		}),
	);
}

/**
 * Records in the worktree's chain marker the content digest a stand-in host gives for its image now, as a save that
 * left the image detached does (see SnapshotMountController.imageDigest).
 */
export function recordImageDigestOf(stateDir: string): void {
	const markerPath = join(stateDir, "chain.json");
	const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
	writeFileSync(markerPath, JSON.stringify({ ...marker, imageDigest: sha256OfFile(String(marker.imagePath)) }));
}

/** The SHA-256 of a file's bytes, the content digest the stand-in hosts in these tests give for an image. */
export function sha256OfFile(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function removeSnapshotSandboxes(): void {
	while (sandboxes.length > 0) {
		rmSync(sandboxes.pop()!, { recursive: true, force: true });
	}
}

export interface MockMountOptions {
	readonly attestation?: (ctx: { chain: string; generation: number; baseId: string }) => unknown;
	readonly failMount?: (ctx: SnapshotMountContext) => Error | undefined;
	readonly onUnmount?: (ctx: SnapshotMountContext) => void;
	readonly withoutCheckpoint?: boolean;
	readonly withoutIsMounted?: boolean;
	/** A host that reports no content digest for its images (see SnapshotMountController.imageDigest). */
	readonly withoutImageDigest?: boolean;
}

export interface MockMount {
	readonly controller: SnapshotMountController;
	readonly mounted: Map<string, string>;
	readonly calls: string[];
	readonly expects: unknown[];
}

/**
 * Mount controller that works on plain sparse files: mounting records the image, checkpoints
 * copy the image and hand back a read-only descriptor, so the real diff and apply code runs
 * without privileges on every OS.
 */
export function createMockMount(options: MockMountOptions = {}): MockMount {
	const mounted = new Map<string, string>();
	const calls: string[] = [];
	const expects: unknown[] = [];
	const controller: SnapshotMountController = {
		async createImage({ imagePath, sizeBytes }) {
			calls.push("createImage");
			const fd = openSync(imagePath, "w");
			try {
				const header = Buffer.alloc(BLOCK, 0x11);
				header.write("MOCKIMG1", 0, "utf8");
				writeSync(fd, header, 0, header.length, 0);
				const tail = Buffer.from("END!");
				writeSync(fd, tail, 0, tail.length, sizeBytes - tail.length);
			} finally {
				closeSync(fd);
			}
		},
		async mount(ctx) {
			calls.push(`mount:${ctx.mountPoint}`);
			expects.push(ctx.expect);
			const failure = options.failMount?.(ctx);
			if (failure) throw failure;
			mkdirSync(ctx.mountPoint, { recursive: true });
			mounted.set(ctx.mountPoint, ctx.imagePath);
		},
		async unmount(ctx) {
			calls.push(`unmount:${ctx.mountPoint}`);
			options.onUnmount?.(ctx);
			mounted.delete(ctx.mountPoint);
		},
	};
	if (!options.withoutCheckpoint) {
		controller.checkpoint = async ({ imagePath, chain, generation, baseId }) => {
			calls.push("checkpoint");
			const clonePath = `${imagePath}.checkpoint.${process.pid}.${Math.random().toString(16).slice(2)}`;
			copyFileSync(imagePath, clonePath);
			const attestation = options.attestation?.({ chain, generation, baseId });
			return { ...checkpointOfCopy(clonePath), ...(attestation !== undefined ? { attestation } : {}) };
		};
		controller.release = async ({ handle }) => {
			calls.push("release");
			releaseCheckpointCopy(handle);
		};
	}
	if (!options.withoutIsMounted) {
		controller.isMounted = async (mountPoint) => mounted.has(mountPoint);
	}
	if (!options.withoutImageDigest) {
		// The digest of an image's bytes, while nothing has it mounted.
		controller.imageDigest = async ({ imagePath }) =>
			[...mounted.values()].some((path) => resolve(path) === resolve(imagePath))
				? undefined
				: sha256OfFile(imagePath);
	}
	return { controller, mounted, calls, expects };
}

export function writeImageBlock(imagePath: string, offset: number, fillByte: number, length = BLOCK): void {
	const fd = openSync(imagePath, "r+");
	try {
		writeSync(fd, Buffer.alloc(length, fillByte), 0, length, offset);
	} finally {
		closeSync(fd);
	}
}

export function readImageSlice(imagePath: string, offset: number, length = BLOCK): Buffer {
	return readFileSync(imagePath).subarray(offset, offset + length);
}

export function snapshotSettings(sandbox: SnapshotSandbox, controller: SnapshotMountController, extra: object = {}) {
	return {
		on: true,
		storage: sandbox.storeUrl,
		baseCacheDir: sandbox.baseCacheDir,
		imageDir: sandbox.imageDir,
		imageSizeBytes: IMAGE_BYTES,
		compression: "zstd" as const,
		mountController: controller,
		...extra,
	};
}

export async function prepareTestBase(sandbox: SnapshotSandbox, controller: SnapshotMountController) {
	return prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		snapshots: snapshotSettings(sandbox, controller),
		agentDir: sandbox.agentDir,
		env: {},
	});
}
