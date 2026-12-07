import assert from "node:assert/strict";
import { chmodSync, fstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	assertMountHelperTarget,
	checkpointMountHelperImage,
	closeMountHelperDescriptor,
	createSocketMountController,
	defaultMountHelperImagePath,
	mountHelperFoldersOf,
	mountHelperImageId,
	mountHelperSlot,
	openMountHelperCheckpoint,
	releaseMountHelperCheckpoint,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.ts";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const UNIX_SOCKET_PATH_MAX = 103;
const SOCKET_DIR_PREFIX = "ah-";

/**
 * Creates a private temporary folder registered for cleanup whose canonical `<dir>/<socketName>` path stays within
 * macOS's 104-byte `sockaddr_un.sun_path` limit (103 UTF-8 bytes plus NUL). Falls back to `/tmp` on Unix when `tmpdir()`
 * is too deep to fit.
 */
function makeSocketDir(socketName = "h.sock"): { readonly dir: string; readonly socket: string } {
	if (process.platform === "win32") {
		const dir = mkdtempSync(join(tmpdir(), SOCKET_DIR_PREFIX));
		dirs.push(dir);
		return { dir, socket: join(dir, socketName) };
	}
	const canonicalTmp = realpathSync(tmpdir());
	const base =
		Buffer.byteLength(join(canonicalTmp, `${SOCKET_DIR_PREFIX}XXXXXX`, socketName), "utf8") <= UNIX_SOCKET_PATH_MAX
			? canonicalTmp
			: "/tmp";
	const dir = realpathSync(mkdtempSync(join(base, SOCKET_DIR_PREFIX)));
	dirs.push(dir);
	chmodSync(dir, 0o700);
	const socket = join(dir, socketName);
	assert.ok(
		Buffer.byteLength(socket, "utf8") <= UNIX_SOCKET_PATH_MAX,
		`Unix socket path exceeds ${UNIX_SOCKET_PATH_MAX} bytes (${Buffer.byteLength(socket, "utf8")}): ${socket}`,
	);
	return { dir, socket };
}

/** Listens on a Unix socket and rejects immediately on bind errors instead of leaving the test hanging. */
async function listenUnixSocket(server: Server, socketPath: string): Promise<void> {
	await new Promise<void>((resolveListening, rejectListening) => {
		const onError = (error: Error) => {
			server.off("listening", onListening);
			rejectListening(error);
		};
		const onListening = () => {
			server.off("error", onError);
			resolveListening();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(socketPath);
	});
}

const folders = { imageDir: "/srv/helper/images", slotDir: "/srv/helper/slots" };

/** `path` as this system writes it: with backslashes on Windows. */
function native(path: string): string {
	return path.split("/").join(sep);
}

/** The error `run` throws, as the fields a caller reads. */
function refusal(run: () => void): { code: string; message: string; retryable: boolean } {
	try {
		run();
	} catch (error) {
		assert.ok(isSnapshotError(error), String(error));
		return { code: error.code, message: error.message, retryable: error.retryable };
	}
	assert.fail("expected a refusal");
}

describe("what a worktree must be for a mount helper to attach it", () => {
	test("an image must be named, and the refusal says where the helper keeps images", () => {
		assert.deepEqual(
			refusal(() =>
				assertMountHelperTarget(folders, { imagePath: undefined, mountPoint: "/srv/helper/slots/a.root" }),
			),
			{
				code: "invalid-setting",
				message: `A mount helper attaches only images in its images folder, so name the image: pass --image ${native("/srv/helper/images/<imageId>.img")} (imagePath).`,
				retryable: false,
			},
		);
		assert.equal(
			refusal(() =>
				assertMountHelperTarget(
					{ slotDir: folders.slotDir },
					{ imagePath: undefined, mountPoint: "/srv/helper/slots/a.root" },
				),
			).message,
			`A mount helper attaches only images in its images folder, so name the image: pass --image ${native("<mountHelperImageDir>/<imageId>.img")} (imagePath).`,
		);
	});

	test("an image must be in the helper's images folder", () => {
		assert.deepEqual(
			refusal(() =>
				assertMountHelperTarget(folders, { imagePath: "/srv/other/a.img", mountPoint: "/srv/helper/slots/a.root" }),
			),
			{
				code: "invalid-setting",
				message: `"/srv/other/a.img" isn't directly inside the mount helper's images folder "/srv/helper/images", so the helper would use a different image. Use ${native("/srv/helper/images/<id>.img")}.`,
				retryable: false,
			},
		);
	});

	test("a chain must be one the helper accepts, or none", () => {
		const target = { imagePath: "/srv/helper/images/a.img", mountPoint: "/srv/helper/slots/a.root" };
		assertMountHelperTarget(folders, target);
		assertMountHelperTarget(folders, { ...target, chain: "chain-a" });
		assert.deepEqual(
			refusal(() => assertMountHelperTarget(folders, { ...target, chain: "Chain_A" })),
			{
				code: "invalid-setting",
				message:
					'The mount helper keeps the chain with the image, and "Chain_A" isn\'t a chain it accepts: use lowercase letters, digits and dashes, at most 63, not starting with a dash.',
				retryable: false,
			},
		);
	});

	test("an image's ID is its name without .img, which must be an ID the helper accepts", () => {
		assert.equal(mountHelperImageId("/srv/helper/images/a-1.img", folders), "a-1");
		for (const name of ["a-1.raw", ".img", "A.img"]) {
			assert.deepEqual(
				refusal(() => mountHelperImageId(`/srv/helper/images/${name}`, folders)),
				{
					code: "invalid-setting",
					message: `"${name}" isn't <id>.img with an ID of lowercase letters, digits and dashes, at most 63, not starting with a dash, which is all a mount helper accepts.`,
					retryable: false,
				},
			);
		}
		assert.deepEqual(
			refusal(() => mountHelperImageId("/srv/helper/images/a.img", {})),
			{
				code: "invalid-setting",
				message:
					"A mount helper names images by ID, so Atomic needs the helper's images folder. Set snapshots.mountHelperImageDir (or ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR) to it.",
				retryable: false,
			},
		);
	});

	test("a worktree in a slot uses the slot's image when none is named, and others use none", () => {
		assert.equal(
			defaultMountHelperImagePath(folders, "/srv/helper/slots/b.root"),
			resolve("/srv/helper/images/b.img"),
		);
		assert.equal(defaultMountHelperImagePath({ slotDir: folders.slotDir }, "/srv/helper/slots/b.root"), undefined);
		assert.equal(defaultMountHelperImagePath(folders, "/srv/elsewhere/b.root"), undefined);
	});

	test("a slot is named by its folder's name without .root, which needs the helper's slots folder", () => {
		assert.equal(mountHelperSlot("/srv/helper/slots/b-2.root", folders), "b-2");
		assert.deepEqual(
			refusal(() => mountHelperSlot("/srv/helper/slots/b.root", { imageDir: folders.imageDir })),
			{
				code: "invalid-setting",
				message:
					"A mount helper names slots by ID, so Atomic needs the helper's slots folder. Set snapshots.mountHelperSlotDir (or ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR) to it.",
				retryable: false,
			},
		);
	});

	test("the helper's folders are the ones the settings name, and only those", () => {
		assert.deepEqual(mountHelperFoldersOf({}), {});
		assert.deepEqual(mountHelperFoldersOf({ mountHelperImageDir: "/i" }), { imageDir: "/i" });
		assert.deepEqual(mountHelperFoldersOf({ mountHelperSlotDir: "/s" }), { slotDir: "/s" });
	});
});

describe("descriptors and clones a mount helper hands over", () => {
	test.skipIf(process.platform === "win32")(
		"releasing a checkpoint closes its descriptor before the helper deletes the clone",
		async () => {
			const { dir: root } = makeSocketDir("helper.sock");
			const images = join(root, "images");
			const slots = join(root, "slots");
			mkdirSync(images);
			mkdirSync(slots);
			writeFileSync(join(images, "a.img"), Buffer.alloc(4096, 7));
			const helper = await startStandInMountHelper({
				root,
				images,
				slots,
				makeSlots: false,
				onCleanup: (cleanup) => {
					cleanups.push(cleanup);
				},
			});
			const controller = createSocketMountController(helper.path, { imageDir: images, slotDir: slots });
			const context = {
				imagePath: join(images, "a.img"),
				mountPoint: join(slots, "a.root"),
				format: "xfs-raw" as const,
				chain: "chain-a",
				generation: 1,
				baseId: "base-1",
			};

			const checkpoint = await controller.checkpoint!(context);
			assert.ok(checkpoint.fd !== undefined);
			assert.equal("clonePath" in checkpoint, false);
			assert.equal("attestation" in checkpoint, false);
			assert.equal("position" in checkpoint, false);
			await controller.release!({ fd: checkpoint.fd, handle: checkpoint.handle });

			assert.throws(() => fstatSync(checkpoint.fd!), { code: "EBADF" });
			assert.deepEqual(helper.ops.slice(-2), ["checkpoint", "release"]);
		},
	);

	test.skipIf(process.platform === "win32")(
		"a checkpoint answered without a descriptor gives the clone back and saves nothing",
		async () => {
			const { dir, socket } = makeSocketDir();
			const requests: Record<string, unknown>[] = [];
			const server = createServer((connection) => {
				connection.once("data", (line) => {
					const request = JSON.parse(String(line)) as Record<string, unknown>;
					requests.push(request);
					connection.end(`${JSON.stringify({ ok: true, op: request.op, handle: "clone-1" })}\n`);
				});
			});
			await listenUnixSocket(server, socket);
			cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
			const controller = createSocketMountController(socket, { imageDir: dir, slotDir: dir });

			const error = await controller.checkpoint!({
				imagePath: join(dir, "a.img"),
				mountPoint: join(dir, "a.root"),
				format: "xfs-raw",
				chain: "chain-a",
				generation: 1,
				baseId: "base-1",
			}).then(
				() => undefined,
				(e: unknown) => e,
			);

			assert.ok(isSnapshotError(error), String(error));
			assert.equal(error.code, "io");
			assert.equal(error.retryable, false);
			assert.equal(
				error.message,
				`Mount helper "${socket}" answered checkpoint without a file descriptor; on Linux and macOS Atomic reads a checkpoint only through the descriptor the helper sends, so nothing was saved.`,
			);
			assert.deepEqual(
				requests.map((request) => [request.op, request.handle]),
				[
					["checkpoint", undefined],
					["release", "clone-1"],
				],
			);
		},
	);

	test("an attach against a record needs the generation it names, and a chain the helper accepts", async () => {
		const controller = createSocketMountController("/run/atomic/no-helper.sock", folders);
		const context = {
			imagePath: "/srv/helper/images/a.img",
			mountPoint: "/srv/helper/slots/a.root",
			format: "xfs-raw" as const,
			expect: { generation: 1 },
		};

		const noGeneration = await controller.mount(context).then(
			() => undefined,
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(noGeneration), String(noGeneration));
		assert.equal(noGeneration.code, "invalid-setting");
		assert.equal(noGeneration.retryable, false);
		const badChain = await controller.mount({ ...context, generation: 1, chain: "Chain_A" }).then(
			() => undefined,
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(badChain), String(badChain));
		assert.equal(badChain.code, "invalid-setting");
		assert.match(badChain.message, /"Chain_A" isn't a chain it accepts/u);
	});
	test.skipIf(process.platform === "win32")(
		"closes a clone's descriptor the helper handed over, and a clone released twice counts as released the second time",
		async () => {
			const { dir: root } = makeSocketDir("helper.sock");
			const images = join(root, "images");
			const slots = join(root, "slots");
			mkdirSync(images);
			mkdirSync(slots);
			writeFileSync(join(images, "a.img"), Buffer.alloc(4096, 7));
			const helper = await startStandInMountHelper({
				root,
				images,
				slots,
				makeSlots: false,
				onCleanup: (cleanup) => {
					cleanups.push(cleanup);
				},
			});

			const clone = await checkpointMountHelperImage(
				helper.path,
				{ imageDir: images, slotDir: slots },
				join(images, "a.img"),
			);
			assert.ok(clone.fd !== undefined);
			assert.equal(fstatSync(clone.fd).size, 4096);
			closeMountHelperDescriptor(clone.fd);
			assert.throws(() => fstatSync(clone.fd!), { code: "EBADF" });
			closeMountHelperDescriptor(undefined);

			assert.deepEqual(await releaseMountHelperCheckpoint(helper.path, clone.handle), { alreadyReleased: false });
			assert.deepEqual(await releaseMountHelperCheckpoint(helper.path, clone.handle), { alreadyReleased: true });
		},
	);

	test("a release the helper couldn't be asked fails, rather than counting as released", async () => {
		const { socket } = makeSocketDir("no-helper.sock");

		const error = await releaseMountHelperCheckpoint(socket, "handle-1").then(
			() => undefined,
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "io");
		assert.equal(error.retryable, false);
		assert.ok(error.message.startsWith(`Mount helper "${socket}" request failed: `), error.message);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a helper this account may not connect to is a privileges refusal",
		async () => {
			const { socket } = makeSocketDir();
			const server = createServer((connection) => connection.end());
			await listenUnixSocket(server, socket);
			cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
			chmodSync(socket, 0o000);

			const error = await releaseMountHelperCheckpoint(socket, "handle-1").then(
				() => undefined,
				(e: unknown) => e,
			);
			assert.ok(isSnapshotError(error), String(error));
			assert.equal(error.code, "privileges");
			assert.equal(error.retryable, false);
			assert.ok(
				error.message.startsWith(`Permission denied connecting to mount helper "${socket}": `),
				error.message,
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"a helper that answers with something other than JSON is refused as corrupt",
		async () => {
			const { socket } = makeSocketDir();
			const server = createServer((connection) => {
				connection.once("data", () => connection.end("not json\n"));
			});
			await listenUnixSocket(server, socket);
			cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

			const error = await releaseMountHelperCheckpoint(socket, "handle-1").then(
				() => undefined,
				(e: unknown) => e,
			);
			assert.ok(isSnapshotError(error), String(error));
			assert.equal(error.code, "corrupt");
			assert.equal(error.retryable, false);
			assert.equal(error.message, `Mount helper "${socket}" returned invalid JSON.`);
		},
	);

	test.skipIf(process.platform === "win32")(
		"refuses checkpoint and open answers that carry neither a file descriptor nor a clonePath, naming the operation",
		async () => {
			const { dir, socket } = makeSocketDir();
			const server = createServer((connection) => {
				connection.once("data", (line) => {
					const request = JSON.parse(String(line)) as Record<string, unknown>;
					// Delay past the native 100 ms minimum clamp so a broken sub-second checkpoint timeout fails.
					setTimeout(() => {
						connection.end(`${JSON.stringify({ ok: true, op: request.op, handle: "h1" })}\n`);
					}, 250);
				});
			});
			await listenUnixSocket(server, socket);
			cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

			const ckptErr = await checkpointMountHelperImage(
				socket,
				{ imageDir: dir, slotDir: dir },
				join(dir, "a.img"),
			).then(
				() => undefined,
				(e: unknown) => e,
			);
			assert.ok(isSnapshotError(ckptErr), String(ckptErr));
			assert.equal(ckptErr.code, "io");
			assert.equal(ckptErr.retryable, false);
			assert.equal(
				ckptErr.message,
				`Mount helper "${socket}" checkpoint returned neither a file descriptor nor a clonePath.`,
			);

			const openErr = await openMountHelperCheckpoint(socket, "h1").then(
				() => undefined,
				(e: unknown) => e,
			);
			assert.ok(isSnapshotError(openErr), String(openErr));
			assert.equal(openErr.code, "io");
			assert.equal(openErr.retryable, false);
			assert.equal(
				openErr.message,
				`Mount helper "${socket}" open returned neither a file descriptor nor a clonePath.`,
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"on Windows, socket checkpoint accepts a clonePath without an fd, omits absent optional fields, and refuses when both are missing",
		async () => {
			const { dir, socket } = makeSocketDir();
			const replies = [
				{ ok: true, op: "checkpoint", clonePath: join(dir, "clone.vhdx") },
				{ ok: true, op: "checkpoint", handle: "h1" },
			];
			const server = createServer((connection) => {
				connection.once("data", () => {
					connection.end(`${JSON.stringify(replies.shift())}\n`);
				});
			});
			await listenUnixSocket(server, socket);
			cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

			const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			try {
				const controller = createSocketMountController(socket, { imageDir: dir, slotDir: dir });
				const context = {
					imagePath: join(dir, "a.img"),
					mountPoint: join(dir, "a.root"),
					format: "vhdx-ntfs" as const,
					chain: "chain-a",
					generation: 1,
					baseId: "base-1",
				};

				const ckpt = await controller.checkpoint!(context);
				assert.deepEqual(ckpt, { clonePath: join(dir, "clone.vhdx") });
				assert.deepEqual(Object.keys(ckpt), ["clonePath"]);

				const missingErr = await controller.checkpoint!(context).then(
					() => undefined,
					(e: unknown) => e,
				);
				assert.ok(isSnapshotError(missingErr), String(missingErr));
				assert.equal(missingErr.code, "io");
				assert.equal(missingErr.retryable, false);
				assert.equal(
					missingErr.message,
					`Mount helper "${socket}" checkpoint returned neither a file descriptor nor a clonePath.`,
				);
			} finally {
				if (originalPlatform !== undefined) Object.defineProperty(process, "platform", originalPlatform);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"a silent release helper times out under the 5-second release budget rather than waiting a minute",
		{ timeout: 15_000 },
		async () => {
			const { socket } = makeSocketDir();
			const openConnections = new Set<Socket>();
			let receivedOp: string | undefined;
			const server = createServer((connection) => {
				openConnections.add(connection);
				connection.on("close", () => openConnections.delete(connection));
				connection.once("data", (chunk) => {
					receivedOp = (JSON.parse(String(chunk)) as { op?: string }).op;
				});
			});
			await listenUnixSocket(server, socket);
			cleanups.push(async () => {
				for (const conn of openConnections) conn.destroy();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			});

			const startedAt = performance.now();
			const error = await releaseMountHelperCheckpoint(socket, "handle-1").then(
				() => undefined,
				(e: unknown) => e,
			);
			const elapsedMs = performance.now() - startedAt;

			assert.equal(receivedOp, "release");
			assert.ok(isSnapshotError(error), String(error));
			assert.equal(error.code, "io");
			assert.match(error.message, /timed out|Resource temporarily unavailable|EAGAIN/iu);
			assert.ok(
				elapsedMs >= 4_000 && elapsedMs < 14_000,
				`expected ~5s release read timeout, got ${Math.round(elapsedMs)}ms`,
			);
		},
	);
});
