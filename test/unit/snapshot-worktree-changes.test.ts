import assert from "node:assert/strict";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, uptime } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	CHANGE_TIME_MARGIN_MS,
	type RecordedListing,
	readClock,
	readWorktreeListing,
	readWorktreeListingInProcess,
	recordableListing,
	waitOutChangeTimeMargin,
	worktreeMatchesRecordedListing,
} from "../../packages/coding-agent/src/core/snapshots/worktree-changes.js";

/** A change time, in nanoseconds, that the next `lstat`s of `path` report in place of the real one. */
const changeTime = vi.hoisted(() => ({
	of: undefined as { readonly path: string; readonly ctimeNs: bigint } | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		lstat: (async (path: string, options?: unknown) => {
			const stats = await fs.lstat(path, options as never);
			const set = changeTime.of;
			if (set === undefined || String(path) !== set.path) return stats;
			return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ctimeNs: set.ctimeNs });
		}) as typeof fs.lstat,
	};
});

/** What the system's monotonic clock reads, in milliseconds, in place of the real one while set. */
const monotonic = vi.hoisted(() => ({ ms: undefined as number | undefined }));
vi.mock("../../packages/coding-agent/src/utils/module-require.js", async (original) => {
	const real = await original<typeof import("../../packages/coding-agent/src/utils/module-require.js")>();
	return {
		...real,
		createModuleRequire: (moduleUrl: string) => {
			const load = real.createModuleRequire(moduleUrl);
			return Object.assign((id: string) => {
				const loaded = load(id) as { monotonicClockMs?: () => number };
				if (id !== "@bastani/atomic-natives" || typeof loaded.monotonicClockMs !== "function") return loaded;
				const clock = loaded.monotonicClockMs;
				return { ...loaded, monotonicClockMs: () => monotonic.ms ?? clock() };
			}, load);
		},
	};
});

const tempDirs: string[] = [];

afterEach(() => {
	changeTime.of = undefined;
	monotonic.ms = undefined;
	vi.restoreAllMocks();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Longer than the margin, so files written before it are older than a baseline taken after it. */
const SETTLE_MS = CHANGE_TIME_MARGIN_MS + 50;

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** A worktree with a nested folder, a file, a symlink and an operating-system volume folder at the top. */
function makeWorktree(): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-worktree-changes-"));
	tempDirs.push(root);
	mkdirSync(join(root, "src", "deep"), { recursive: true });
	writeFileSync(join(root, "src", "deep", "a.txt"), "alpha\n");
	writeFileSync(join(root, "README.md"), "readme\n");
	if (process.platform !== "win32") symlinkSync("README.md", join(root, "link"));
	mkdirSync(join(root, ".fseventsd"));
	writeFileSync(join(root, ".fseventsd", "log"), "0");
	return root;
}

async function settledListing(root: string, os: NodeJS.Platform = process.platform): Promise<RecordedListing> {
	await sleep(SETTLE_MS);
	return { digest: (await readWorktreeListing(root, { os })).digest, fixedAt: await readClock() };
}

describe("what counts as a change to a mounted worktree", () => {
	test("nothing changed: two listings in a row match, and reading files changes nothing", async () => {
		const root = makeWorktree();
		const recorded = await settledListing(root);
		readFileSync(join(root, "src", "deep", "a.txt"));
		readFileSync(join(root, "README.md"));
		assert.equal(await worktreeMatchesRecordedListing(root, recorded), true);
		assert.equal(await worktreeMatchesRecordedListing(root, recorded), true);
	});

	test("a listing recorded in one process is compared in the next one, whose own clocks start at its start", async () => {
		const root = makeWorktree();
		const recorded = await settledListing(root);
		// What the next process sees under Bun: process.hrtime and performance.now count from that process's start.
		const freshProcess = vi.spyOn(process.hrtime, "bigint").mockReturnValue(5_000_000n);
		try {
			assert.equal(await worktreeMatchesRecordedListing(root, recorded), true);
		} finally {
			freshProcess.mockRestore();
		}
	});

	const edits: ReadonlyArray<{ readonly name: string; readonly edit: (root: string) => void; readonly posix?: true }> =
		[
			{
				name: "rewriting a file with the same size",
				edit: (r) => writeFileSync(join(r, "src", "deep", "a.txt"), "ALPHA\n"),
			},
			{
				name: "creating a file in a nested folder",
				edit: (r) => writeFileSync(join(r, "src", "deep", "b.txt"), "b"),
			},
			{ name: "deleting a nested file", edit: (r) => unlinkSync(join(r, "src", "deep", "a.txt")) },
			{ name: "deleting a top-level file", edit: (r) => unlinkSync(join(r, "README.md")) },
			{ name: "creating a top-level file", edit: (r) => writeFileSync(join(r, "NEW.md"), "new") },
			{
				name: "renaming a file inside a folder",
				edit: (r) => renameSync(join(r, "src", "deep", "a.txt"), join(r, "src", "deep", "z.txt")),
			},
			{
				name: "setting a file's times back after writing it",
				edit: (r) => {
					const path = join(r, "src", "deep", "a.txt");
					const before = statSync(path);
					writeFileSync(path, "omega\n");
					utimesSync(path, before.atime, before.mtime);
				},
			},
			{
				name: "changing a file's mode",
				edit: (r) => chmodSync(join(r, "src", "deep", "a.txt"), 0o600),
				posix: true,
			},
			{ name: "changing the top folder's mode", edit: (r) => chmodSync(r, 0o755), posix: true },
			{ name: "setting the top folder's times", edit: (r) => utimesSync(r, new Date(0), new Date(981173106000)) },
			{
				name: "adding a hard link",
				edit: (r) => linkSync(join(r, "README.md"), join(r, "src", "hard")),
				posix: true,
			},
			{
				name: "pointing a symlink somewhere else",
				edit: (r) => {
					unlinkSync(join(r, "link"));
					symlinkSync("src", join(r, "link"));
				},
				posix: true,
			},
		];
	for (const { name, edit, posix } of edits) {
		test.skipIf(posix === true && process.platform === "win32")(`${name} is a change`, async () => {
			const root = makeWorktree();
			const recorded = await settledListing(root);
			edit(root);
			assert.equal(await worktreeMatchesRecordedListing(root, recorded), false);
		});
	}

	test("what the operating system writes in its own folders at the top doesn't count where it makes them", async () => {
		const root = makeWorktree();
		const mac = await settledListing(root, "darwin");
		writeFileSync(join(root, ".fseventsd", "log"), "1");
		writeFileSync(join(root, ".fseventsd", "next"), "2");
		assert.equal(await worktreeMatchesRecordedListing(root, mac, { os: "darwin" }), true);

		const linux = await settledListing(root, "linux");
		writeFileSync(join(root, ".fseventsd", "log"), "2");
		assert.equal(await worktreeMatchesRecordedListing(root, linux, { os: "linux" }), false);
	});

	test("a worktree whose folder can't be read doesn't match the listing recorded for it", async () => {
		const root = makeWorktree();
		const recorded = await settledListing(root);
		rmSync(root, { recursive: true, force: true });
		assert.equal(await worktreeMatchesRecordedListing(root, recorded), false);
	});

	test("a listing is recorded only when every entry is older than the fixed content by the margin", async () => {
		const root = makeWorktree();
		await sleep(SETTLE_MS);
		const fixedAt = await readClock();
		const listing = await readWorktreeListing(root);
		assert.deepEqual(await recordableListing(listing, fixedAt), { digest: listing.digest, fixedAt });

		writeFileSync(join(root, "src", "deep", "a.txt"), "late\n");
		assert.equal(await recordableListing(await readWorktreeListing(root), await readClock()), undefined);
	});

	test("a file written right before a save starts never keeps that save from recording its listing", async () => {
		const root = makeWorktree();
		for (let write = 0; write < 30; write += 1) {
			writeFileSync(join(root, "README.md"), `write ${write}\n`);
			// What a save does first: note when it started, wait out the margin, then fix its content.
			const startedAt = performance.now();
			await waitOutChangeTimeMargin(startedAt);
			const fixedAt = await readClock();
			assert.notEqual(
				await recordableListing(await readWorktreeListing(root), fixedAt),
				undefined,
				`write ${write}`,
			);
		}
	});

	test("the clock a listing is fixed on is the system's monotonic clock, counting milliseconds", async () => {
		const started = performance.now();
		const first = await readClock();
		await sleep(50);
		const second = await readClock();
		const elapsed = performance.now() - started;
		// Read through Atomic's native module, so every process of this boot reads it alike.
		assert.doesNotMatch(first.bootId, /\/process-/u);
		assert.ok(first.monotonicMs > 0, `${first.monotonicMs}`);
		const counted = second.monotonicMs - first.monotonicMs;
		assert.ok(counted >= 45 && counted <= elapsed + 5, `${counted} ms counted, ${elapsed} ms elapsed`);
	});

	test("a listing is not recorded when the wall clock moved back after the content was fixed", async () => {
		const root = makeWorktree();
		await sleep(SETTLE_MS);
		const now = await readClock();
		const readBeforeAStepBack = { ...now, wallMs: now.wallMs + 30_000 };
		assert.equal(await recordableListing(await readWorktreeListing(root), readBeforeAStepBack), undefined);
		assert.ok(CHANGE_TIME_MARGIN_MS < 30_000);
	});

	test("a listing is not recorded when the machine restarted, or its monotonic clock reads earlier, since the content was fixed", async () => {
		const root = makeWorktree();
		await sleep(SETTLE_MS);
		const now = await readClock();
		const listing = await readWorktreeListing(root);
		assert.equal(await recordableListing(listing, { ...now, bootId: "an earlier boot" }), undefined);
		assert.equal(await recordableListing(listing, { ...now, monotonicMs: now.monotonicMs + 60_000 }), undefined);
	});

	test("a wall clock that fell behind the monotonic clock by at most 20 ms still records the listing", async () => {
		const root = makeWorktree();
		await sleep(SETTLE_MS);
		const listing = await readWorktreeListing(root);
		// Both clocks stand still: the wall clock an hour ahead, so every entry is older than the content.
		const wallMs = Date.now() + 60 * 60 * 1000;
		vi.spyOn(Date, "now").mockReturnValue(wallMs);
		monotonic.ms = 5_000;
		const { bootId } = await readClock();
		const fixedAt = (behindMs: number) => ({ wallMs, monotonicMs: 5_000 - behindMs, bootId });
		assert.equal((await recordableListing(listing, fixedAt(20)))?.digest, listing.digest);
		assert.equal(await recordableListing(listing, fixedAt(21)), undefined);
	});

	test("an entry whose change time is exactly the margin before the content was fixed is too recent to record", async () => {
		// An empty worktree spelled with a trailing separator, so its listing is read on this thread, where the change
		// time of its only entry, the folder itself, is set to a whole millisecond ten seconds ago.
		const root = mkdtempSync(join(tmpdir(), "atomic-worktree-changes-"));
		tempDirs.push(root);
		const mountPoint = `${root}${sep}`;
		const changedAtMs = Date.now() - 10_000;
		changeTime.of = { path: mountPoint, ctimeNs: BigInt(changedAtMs) * 1_000_000n };
		const clock = await readClock();
		const fixedAt = (wallMs: number) => ({ ...clock, wallMs });
		const listing = await readWorktreeListing(mountPoint);
		assert.equal(await recordableListing(listing, fixedAt(changedAtMs + CHANGE_TIME_MARGIN_MS)), undefined);
		assert.equal(
			(await recordableListing(listing, fixedAt(changedAtMs + CHANGE_TIME_MARGIN_MS + 1)))?.digest,
			listing.digest,
		);
	});

	test("the boot a clock reading names is this boot of the machine", async () => {
		const first = await readClock();
		const second = await readClock();
		assert.equal(first.bootId, second.bootId);
		if (process.platform === "linux") {
			assert.equal(first.bootId, readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
		} else {
			assert.match(first.bootId, /^boot-\d+$/u);
		}
	});

	test.skipIf(process.platform !== "linux")(
		"elsewhere than Linux, the boot is named by the minute the machine started, the same for every reading",
		async () => {
			const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
			Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
			try {
				const first = await readClock();
				const bootMinute = Math.round((Date.now() - uptime() * 1000) / 60_000);
				assert.ok(
					[bootMinute - 1, bootMinute, bootMinute + 1].map((minute) => `boot-${minute}`).includes(first.bootId),
					first.bootId,
				);
				assert.equal((await readClock()).bootId, first.bootId);
			} finally {
				Object.defineProperty(process, "platform", realPlatform);
			}
		},
	);

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a folder that can't be read makes the listing fail, and the worktree doesn't count as unchanged",
		async () => {
			const root = makeWorktree();
			const recorded = await settledListing(root);
			chmodSync(join(root, "src", "deep"), 0o000);
			try {
				await assert.rejects(readWorktreeListing(root), /Permission denied/u);
				assert.equal(await worktreeMatchesRecordedListing(root, recorded), false);
			} finally {
				chmodSync(join(root, "src", "deep"), 0o755);
			}
		},
	);

	test("a worktree that isn't mounted, or whose mount can't be checked, doesn't count as unchanged", async () => {
		const root = makeWorktree();
		const recorded = await settledListing(root);
		assert.equal(await worktreeMatchesRecordedListing(root, recorded, { isMounted: async () => true }), true);
		assert.equal(await worktreeMatchesRecordedListing(root, recorded, { isMounted: async () => false }), false);
		const failing = async (): Promise<boolean> => {
			throw new Error("mount table unreadable");
		};
		assert.equal(await worktreeMatchesRecordedListing(root, recorded, { isMounted: failing }), false);
	});
});

const hasNativeWalk = process.platform === "linux" || process.platform === "darwin";

/** Names whose JavaScript (UTF-16) order differs from their UTF-8 byte order, and other names a walk must keep exact. */
const awkwardNames = [
	"x\u{E000}",
	"x\u{1F600}",
	"x\u{FFFD}",
	"x\u{10000}",
	"café",
	"name with spaces",
	"tab\tname",
	"back\\slash",
	"Z",
	"a",
	"\u{FEFF}starts-with-a-byte-order-mark",
];

/** A worktree with many folders and files, hard links, links with odd targets, several modes and awkward names. */
function makeWideWorktree(): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-worktree-wide-"));
	tempDirs.push(root);
	for (let folder = 0; folder < 40; folder += 1) {
		const dir = join(root, `pkg-${folder}`, "lib", folder % 3 === 0 ? "deep/er" : "");
		mkdirSync(dir, { recursive: true });
		for (let file = 0; file < 50; file += 1) writeFileSync(join(dir, `f${file}.js`), "x".repeat(file * 7));
	}
	mkdirSync(join(root, "awkward"));
	for (const name of awkwardNames) writeFileSync(join(root, "awkward", name), name);
	mkdirSync(join(root, "empty"));
	linkSync(join(root, "pkg-1", "lib", "f3.js"), join(root, "hard-link.js"));
	symlinkSync("pkg-2/lib/f4.js", join(root, "relative-link"));
	symlinkSync("/nowhere/at/all", join(root, "dangling-link"));
	symlinkSync("caf\u00e9/\u{1F600}", join(root, "unicode-link"));
	symlinkSync("pkg-3", join(root, "folder-link"));
	chmodSync(join(root, "pkg-4", "lib", "f1.js"), 0o755);
	chmodSync(join(root, "pkg-5"), 0o700);
	mkdirSync(join(root, "pkg-6", ".fseventsd"), { recursive: true });
	writeFileSync(join(root, "pkg-6", ".fseventsd", "kept"), "a skipped name below the top is listed");
	mkdirSync(join(root, ".fseventsd"));
	writeFileSync(join(root, ".fseventsd", "log"), "0");
	mkdirSync(join(root, "lost+found"));
	return root;
}

describe.runIf(hasNativeWalk)("the native listing walk", () => {
	test("is built into this Atomic", () => {
		const binding = createRequire(import.meta.url)("@bastani/atomic-natives") as { worktreeListing?: unknown };
		assert.equal(
			typeof binding.worktreeListing,
			"function",
			"the native module has no worktreeListing: rebuild it with `npm run build --workspace packages/natives`",
		);
	});

	test("lists exactly what the in-process walk lists, for each platform's volume folders", async () => {
		const root = makeWideWorktree();
		for (const os of ["linux", "darwin", "win32"] as const) {
			const native = await readWorktreeListing(root, { os });
			const inProcess = await readWorktreeListingInProcess(root, { os });
			assert.equal(native.digest, inProcess.digest, os);
			assert.equal(native.newestCtimeNs, inProcess.newestCtimeNs, os);
		}
		assert.notEqual(
			(await readWorktreeListing(root, { os: "linux" })).digest,
			(await readWorktreeListing(root, { os: "darwin" })).digest,
		);
	});

	test("sees every change the in-process walk sees", async () => {
		const root = makeWideWorktree();
		const before = await readWorktreeListing(root);
		writeFileSync(join(root, "pkg-7", "lib", "f9.js"), "y".repeat(9 * 7));
		const after = await readWorktreeListing(root);
		assert.notEqual(after.digest, before.digest);
		assert.equal(after.digest, (await readWorktreeListingInProcess(root)).digest);
		assert.ok(after.newestCtimeNs >= before.newestCtimeNs);
	});

	test("orders any mix of names the way the in-process walk does", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-worktree-names-"));
		tempDirs.push(root);
		const alphabet = ["a", "Z", "0", "-", ".", "é", "\u{E000}", "\u{FFFD}", "\u{10000}", "\u{1F600}", "\u{FF5E}"];
		let seed = 7;
		const next = (): number => {
			seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
			return seed;
		};
		const names = new Set<string>();
		while (names.size < 300) {
			const length = 1 + (next() % 6);
			let name = "";
			for (let i = 0; i < length; i += 1) name += alphabet[next() % alphabet.length];
			if (name !== "." && name !== "..") names.add(name);
		}
		for (const name of names) writeFileSync(join(root, name), name);
		const native = await readWorktreeListing(root);
		assert.equal(native.digest, (await readWorktreeListingInProcess(root)).digest);
	});

	test.runIf(typeof process.getuid === "function" && process.getuid() !== 0)(
		"fails, like the in-process walk, on a folder it can't read",
		async () => {
			const root = makeWideWorktree();
			chmodSync(join(root, "pkg-9"), 0o000);
			try {
				await assert.rejects(readWorktreeListing(root));
				await assert.rejects(readWorktreeListingInProcess(root));
			} finally {
				chmodSync(join(root, "pkg-9"), 0o755);
			}
		},
	);

	test.runIf(process.platform === "linux")(
		"fails, like the in-process walk, on a name that isn't UTF-8, even beside a valid name that looks the same",
		async () => {
			const root = makeWideWorktree();
			writeFileSync(join(root, "pkg-8", "lib", "f\u{FFFD}."), "the valid lookalike");
			writeFileSync(
				Buffer.concat([Buffer.from(join(root, "pkg-8", "lib")), Buffer.from([0x2f, 0x66, 0xff, 0x2e])]),
				"",
			);
			await assert.rejects(readWorktreeListing(root));
			await assert.rejects(readWorktreeListingInProcess(root));
		},
	);
});
