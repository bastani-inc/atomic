import assert from "node:assert/strict";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import { lockShared, sharedClockNow, sharedClockOffset } from "../src/core/storage/shared-clock.js";

const names = vi.hoisted(() => [] as Buffer[]);
vi.mock("node:crypto", async (original) => {
	const crypto = await original<typeof import("node:crypto")>();
	return { ...crypto, randomBytes: (n: number) => names.shift() ?? crypto.randomBytes(n) };
});

const io = vi.hoisted(() => ({
	calls: [] as string[],
	afterList: undefined as (() => void) | undefined,
	refuseDelete: false,
	withoutDeleteOnClose: false,
	beforeOpen: undefined as (() => void) | undefined,
	afterOpen: undefined as (() => void) | undefined,
	beforeUnlink: undefined as (() => void) | undefined,
	nativeTick: undefined as (() => number) | undefined,
	onStat: undefined as ((path: string) => void) | undefined,
	refusalClock: undefined as { now: number; stamp: number } | undefined,
	stamp: 0,
	closeError: undefined as NodeJS.ErrnoException | undefined,
	utimesError: undefined as NodeJS.ErrnoException | undefined,
	afterUtimes: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		open: (path: string, flags: string, callback: (err: NodeJS.ErrnoException | null, fd: number) => void) => {
			io.calls.push("open");
			io.beforeOpen?.();
			if (io.refusalClock) io.refusalClock.stamp = io.refusalClock.now;
			fs.open(path, flags, (error, fd) => {
				if (!error) io.afterOpen?.();
				callback(error, fd);
			});
		},
		stat: (path: string, callback: (err: NodeJS.ErrnoException | null, stats?: import("node:fs").Stats) => void) => {
			io.calls.push("stat");
			fs.stat(path, (error, stats) => {
				if (error) return callback(error);
				io.onStat?.(path);
				io.stamp = stats.mtimeMs;
				callback(null, stats);
			});
		},
		unlink: (path: string, callback: (err: NodeJS.ErrnoException | null) => void) => {
			io.calls.push("unlink");
			io.beforeUnlink?.();
			if (io.refusalClock) io.refusalClock.now += 150;
			if (io.refuseDelete) return callback(Object.assign(new Error("sharing violation"), { code: "EBUSY" }));
			fs.unlink(path, callback);
		},
		close: (fd: number, callback: (err: NodeJS.ErrnoException | null) => void) => {
			io.calls.push("close");
			fs.close(fd, (error) => callback(io.closeError ?? error));
		},
		utimes: (
			path: string,
			atime: import("node:fs").TimeLike,
			mtime: import("node:fs").TimeLike,
			callback: (err: NodeJS.ErrnoException | null) => void,
		) => {
			if (io.utimesError) return callback(io.utimesError);
			fs.utimes(path, atime, mtime, (error) => {
				if (!error) io.afterUtimes?.(path);
				callback(error);
			});
		},
	};
});
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		open: (...args: Parameters<typeof fs.open>) => {
			io.calls.push("open");
			io.beforeOpen?.();
			return fs.open(...args).then((file) => {
				io.afterOpen?.();
				return file;
			});
		},
		stat: async (path: string) => {
			io.calls.push("stat");
			const result = await fs.stat(path);
			io.onStat?.(path);
			io.stamp = result.mtimeMs;
			return io.refusalClock ? { ...result, mtimeMs: io.refusalClock.stamp } : result;
		},
		unlink: (path: string) => {
			io.calls.push("unlink");
			io.beforeUnlink?.();
			if (io.refusalClock) io.refusalClock.now += 150;
			if (io.refuseDelete) return Promise.reject(Object.assign(new Error("sharing violation"), { code: "EBUSY" }));
			return fs.unlink(path);
		},
		readdir: async (path: string) => {
			io.calls.push("readdir");
			const entries = await fs.readdir(path);
			io.afterList?.();
			return entries;
		},
	};
});

const loadedKey = Symbol.for("@bastani/atomic/windows-temporary@4");
let originalRegistration: PropertyDescriptor | undefined;
beforeAll(() => {
	if (process.platform !== "win32") return;
	const binding = createRequire(import.meta.url)("@bastani/atomic-natives");
	originalRegistration = Object.getOwnPropertyDescriptor(process, loadedKey);
	assert.ok(originalRegistration);
	Object.defineProperty(process, loadedKey, {
		configurable: true,
		get: () =>
			io.withoutDeleteOnClose
				? undefined
				: {
						deref: () => ({
							...binding,
							windowsClockTick: () => io.refusalClock?.now ?? io.nativeTick?.() ?? binding.windowsClockTick(),
							readWindowsClockProbe: async (path: string) => {
								io.calls.push("sample");
								io.beforeOpen?.();
								const clock = io.refusalClock;
								if (!clock) {
									const reading = await binding.readWindowsClockProbe(path);
									if (reading) {
										if (io.nativeTick) reading.sampledAtMs = io.nativeTick();
										io.stamp = reading.mtimeMs;
										io.onStat?.(path);
										const pending = reading.pending;
										// Closing the native probe deletes it, so it is the native path's unlink.
										if (pending)
											return {
												...reading,
												pending: {
													close: () => {
														io.beforeUnlink?.();
														return pending.close();
													},
												},
											};
									}
									return reading;
								}
								clock.stamp = clock.now;
								return {
									mtimeMs: clock.stamp,
									sampledAtMs: clock.now,
									pending: {
										close: async () => {
											clock.now += 150;
										},
									},
								};
							},
						}),
					},
	});
});
afterAll(() => {
	if (originalRegistration) Object.defineProperty(process, loadedKey, originalRegistration);
});

afterEach(() => {
	io.calls.length = 0;
	io.afterList = undefined;
	io.refuseDelete = false;
	io.withoutDeleteOnClose = false;
	io.refusalClock = undefined;
	io.beforeOpen = undefined;
	io.afterOpen = undefined;
	io.beforeUnlink = undefined;
	io.nativeTick = undefined;
	io.onStat = undefined;
	io.closeError = undefined;
	io.utimesError = undefined;
	io.afterUtimes = undefined;
	names.length = 0;
	vi.restoreAllMocks();
});

test.runIf(process.platform === "win32")(
	"a Windows probe is reclaimed even when deleting its name is refused (#5605, #5634)",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "clock-cleanup-"));
		try {
			io.refuseDelete = true;
			const time = Date.now.bind(Date);
			vi.spyOn(Date, "now").mockImplementation(() => time() + 180_000);
			const offset = await sharedClockOffset(directory);
			assert.ok(Math.abs(offset + 180_000) < 10_000, `expected a filesystem reading; got ${offset}`);
			io.refuseDelete = false;
			await sharedClockOffset(`${directory}/.`);
			assert.deepEqual(readdirSync(directory), []);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.runIf(process.platform === "win32")(
	"a slow refused delete costs a reading only one refusal and does not skew the offset (#5605, #5674)",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "clock-refused-"));
		try {
			await sharedClockOffset(directory); // the periodic sweep is not due during the timed reading
			const start = Date.now();
			const clock = { now: start, stamp: 0 };
			io.refusalClock = clock;
			io.refuseDelete = true;
			vi.spyOn(Date, "now").mockImplementation(() => clock.now);
			vi.spyOn(performance, "now").mockImplementation(() => clock.now);
			const offset = await sharedClockOffset(directory);
			assert.equal(clock.now - start, 150);
			assert.equal(offset, 0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.runIf(process.platform === "win32")(
	"a compatible reader does not keep a finished probe's name in the pool (#5605)",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "clock-reader-"));
		let reader: number | undefined;
		try {
			io.onStat = (path) => {
				reader ??= openSync(path, "r");
			};
			await sharedClockOffset(directory);
			assert.notEqual(reader, undefined);
			assert.deepEqual(readdirSync(directory), []);
		} finally {
			if (reader !== undefined) closeSync(reader);
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.runIf(process.platform === "win32")(
	"a failed create in a missing directory is not tried again with the binding loaded (#5674)",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "clock-missing-"));
		try {
			assert.equal(await sharedClockOffset(join(directory, "missing")), 0);
			assert.deepEqual(io.calls, ["sample"]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("without delete-on-close a reading stays accurate and performs just its original I/O (#5605, #5674)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-fallback-"));
	try {
		io.withoutDeleteOnClose = true;
		const time = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(time + 180_000);
		vi.spyOn(performance, "now").mockReturnValue(0);
		await sharedClockOffset(directory); // warm the periodic directory sweep
		io.calls.length = 0;
		io.refuseDelete = true;
		const offset = await sharedClockOffset(directory);
		assert.equal(offset, io.stamp - (time + 180_000));
		assert.deepEqual(io.calls, ["open", "close", "stat", "unlink"]);
		assert.equal(readdirSync(directory).length, 1);
		io.refuseDelete = false;
		io.calls.length = 0;
		await sharedClockOffset(directory);
		assert.deepEqual(io.calls, ["open", "close", "stat", "unlink"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("an invalid directory returns the local clock fallback (#5674)", async () => {
	io.withoutDeleteOnClose = true;
	vi.spyOn(Date, "now").mockReturnValue(123_456);
	assert.equal(await sharedClockOffset("ok\0bad"), 0);
	assert.equal(await sharedClockNow("ok\0bad"), 123_456);
});

test("a civil clock correction before a failed probe is delivered does not move its fallback (#5674)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-fallback-step-"));
	try {
		let time = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => time);
		io.beforeOpen = () => {
			time += 180_000;
		};
		assert.equal(await sharedClockNow(join(directory, "missing")), 10_000);
		assert.equal(time, 190_000);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("probe queue time is not added to the filesystem timestamp (#5050, #5674)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-queued-"));
	try {
		let elapsed = 0;
		const end = Date.now();
		io.nativeTick = () => elapsed;
		vi.spyOn(Date, "now").mockImplementation(() => end - 7_000 + elapsed);
		vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		io.beforeOpen = () => {
			elapsed += 7_000;
		};
		const now = await sharedClockNow(directory);
		assert.equal(elapsed, 7_000);
		// The time is the probe's stamp advanced from when its stat was delivered, never from before it was created,
		// so the shared clock is not put ahead of the actual creation stamp to falsely age a live marker.
		assert.equal(now, io.stamp);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a paused contender cannot take a renewed lock (#5050)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-paused-lock-"));
	const slot = join(directory, "slot");
	let release: (() => Promise<void>) | undefined;
	try {
		mkdirSync(`${slot}.lock`);
		let elapsed = 0;
		const end = Date.now();
		io.nativeTick = () => elapsed;
		vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		vi.spyOn(Date, "now").mockImplementation(() => end - 7_000 + elapsed);
		io.beforeOpen = () => {
			elapsed = 7_000;
			// The owner refreshed while the contender was descheduled before entering the worker.
			utimesSync(`${slot}.lock`, new Date(end), new Date(end));
		};
		await assert.rejects(
			async () => {
				release = await lockShared(slot, { realpath: false, stale: 5_000, retries: 0 });
			},
			{ code: "ELOCKED" },
		);
		assert.equal(elapsed, 7_000);
	} finally {
		await release?.();
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each(["suspend during cleanup", "delayed stat delivery", "delayed open delivery"] as const)(
	"a renewing lock stays fresh across %s on the ordinary clock path (#5050)",
	async (schedule) => {
		io.withoutDeleteOnClose = true;
		const directory = mkdtempSync(join(tmpdir(), "clock-suspended-owner-"));
		const slot = join(directory, "slot");
		const lock = `${slot}.lock`;
		const heartbeat = Promise.withResolvers<number>();
		const wall = Date.now.bind(Date);
		let advanced = 0;
		let renewing = false;
		const elapsed = performance.now.bind(performance);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + advanced);
		vi.spyOn(performance, "now").mockImplementation(
			() => elapsed() + (schedule === "suspend during cleanup" ? 0 : advanced),
		);
		let release: (() => Promise<void>) | undefined;
		const timeout = setTimeout(() => heartbeat.reject(new Error("owner did not renew")), 10_000);
		try {
			release = await lockShared(slot, {
				realpath: false,
				stale: 30_000,
				update: 1_000,
				onCompromised: heartbeat.reject,
			});
			io.onStat = (path) => {
				if (path === lock) {
					// The owner verifies its previous stamp, then reads back its next real heartbeat.
					if (advanced) heartbeat.resolve(Date.now() - statSync(lock).mtimeMs);
					else renewing = true;
				} else if (renewing && schedule === "delayed stat delivery" && path.endsWith(".probe")) {
					advanced = 16_000;
				}
			};
			io.afterOpen = () => {
				if (renewing && schedule === "delayed open delivery") advanced = 16_000;
			};
			io.beforeUnlink = () => {
				if (renewing && schedule === "suspend during cleanup") advanced = 16_000;
			};
			const age = await heartbeat.promise;
			assert.equal(advanced, 16_000);
			assert.ok(age < 30_000, `the refreshed lock appeared ${age} ms old`);
		} finally {
			clearTimeout(timeout);
			await release?.();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("a reading's filesystem time includes the sweep of old probes (#5674)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-time-"));
	try {
		let time = Date.now();
		io.nativeTick = () => time;
		vi.spyOn(Date, "now").mockImplementation(() => time);
		vi.spyOn(performance, "now").mockImplementation(() => time);
		io.afterList = () => {
			time += 1_000;
		};
		const now = await sharedClockNow(directory);
		assert.equal(now, io.stamp + 1_000);
		if (process.platform !== "win32") assert.deepEqual(io.calls, ["open", "close", "stat", "unlink", "readdir"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a reading's filesystem time includes a probe delete that takes a second to fail (#5674)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-slow-delete-"));
	try {
		await sharedClockOffset(directory); // the periodic sweep is not due during the timed reading
		let time = Date.now();
		io.nativeTick = () => time;
		vi.spyOn(Date, "now").mockImplementation(() => time);
		vi.spyOn(performance, "now").mockImplementation(() => time);
		io.refuseDelete = true;
		io.beforeUnlink = () => {
			time += 1_000;
		};
		const now = await sharedClockNow(directory);
		assert.equal(time - Date.now(), 0);
		// The time is read after the delete, not before it: it is the filesystem's time when the reading returns.
		assert.equal(now, io.stamp + 1_000);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a probe whose delete was refused is not deleted by name later, so a new file given its name stays (#5674)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-replaced-"));
	try {
		await sharedClockOffset(directory); // the periodic sweep is not due during these readings
		const name = Buffer.alloc(8, 0xcd);
		names.push(name);
		const refused = join(directory, `.clock-${name.toString("hex")}.probe`);
		io.refuseDelete = true;
		await sharedClockNow(directory);
		io.refuseDelete = false;
		// Another process removes the probe, and a new file is created under exactly its name.
		rmSync(refused, { force: true });
		writeFileSync(refused, "a later file");
		io.calls.length = 0;
		await sharedClockNow(directory);
		await sharedClockOffset(directory);
		assert.equal(readFileSync(refused, "utf8"), "a later file");
		const reading = process.platform === "win32" ? ["sample"] : ["open", "close", "stat", "unlink"];
		assert.deepEqual(io.calls, [...reading, ...reading]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each([180_000, -45_000])(
	"stepping the reader's wall clock %i ms during cleanup does not move the filesystem's time (#5674)",
	async (shift) => {
		const directory = mkdtempSync(join(tmpdir(), "clock-step-"));
		try {
			const time = Date.now.bind(Date);
			let step = 0;
			vi.spyOn(Date, "now").mockImplementation(() => time() + step);
			io.afterList = () => {
				step = shift;
			};
			const now = await sharedClockNow(directory);
			assert.equal(step, shift);
			// A marker's age must neither jump by the step nor lag behind main's reading by it.
			assert.ok(Math.abs(now - io.stamp) < 10_000, `filesystem time jumped by ${now - io.stamp} ms`);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("stepping the reader's wall clock back during a reading does not let its sweep remove a fresh probe (#5674)", async () => {
	io.withoutDeleteOnClose = true;
	const directory = mkdtempSync(join(tmpdir(), "clock-step-back-"));
	try {
		// Another process's probe, stamped after the clock of the filesystem and of this host stepped back 11 minutes.
		const fresh = join(directory, ".clock-0123456789abcdef.probe");
		writeFileSync(fresh, "");
		const stamped = new Date(Date.now() - 11 * 60_000);
		utimesSync(fresh, stamped, stamped);
		const time = Date.now.bind(Date);
		let step = 0;
		vi.spyOn(Date, "now").mockImplementation(() => time() + step);
		io.beforeUnlink = () => {
			step = -11 * 60_000;
		};
		await sharedClockNow(directory);
		assert.equal(step, -11 * 60_000);
		assert.deepEqual(readdirSync(directory), [".clock-0123456789abcdef.probe"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a clock step during a relative reading does not make a fresh lock thirty seconds old (#5050, #5674)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-relative-step-"));
	try {
		const time = Date.now.bind(Date);
		let step = 0;
		vi.spyOn(Date, "now").mockImplementation(() => time() + step);
		io.onStat = () => {
			step = 45_000;
		};
		const offset = await sharedClockOffset(directory);
		assert.equal(step, 45_000);
		assert.ok(Date.now() + offset - io.stamp < 30_000, "fresh lock appeared stale");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each([180_000, -45_000])(
	"a %i ms civil clock step during a renewal's probe cleanup does not move the renewed lock's timestamp (#5050)",
	async (step) => {
		const directory = mkdtempSync(join(tmpdir(), "clock-renew-step-"));
		const slot = join(directory, "slot");
		const lock = `${slot}.lock`;
		const wall = Date.now.bind(Date);
		let shift = 0;
		let phase: "acquiring" | "watching" | "verified" | "stepped" = "acquiring";
		const heartbeat = Promise.withResolvers<number>();
		const timeout = setTimeout(() => heartbeat.reject(new Error("owner did not renew")), 10_000);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + shift);
		let release: (() => Promise<void>) | undefined;
		try {
			release = await lockShared(slot, {
				realpath: false,
				stale: 30_000,
				update: 1_000,
				onCompromised: heartbeat.reject,
			});
			phase = "watching";
			io.onStat = (path) => {
				if (path !== lock) return;
				// The owner verifies its previous stamp, then reads back the stamp it renewed.
				if (phase === "watching") phase = "verified";
				else if (phase === "stepped") heartbeat.resolve(wall() - statSync(lock).mtimeMs);
			};
			io.beforeUnlink = () => {
				// The renewal's probe was sampled; only its cleanup remains when the civil clock steps.
				if (phase !== "verified") return;
				phase = "stepped";
				shift = step;
			};
			const age = await heartbeat.promise;
			assert.equal(shift, step);
			assert.ok(Math.abs(age) < 10_000, `the renewed lock is ${age} ms old by the filesystem's clock`);
		} finally {
			clearTimeout(timeout);
			await release?.();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("a clock reading preserves a recent file on a probe name collision and still measures the directory (#5634)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-collision-"));
	try {
		const name = Buffer.alloc(8, 0xab);
		names.push(name);
		const existing = join(directory, `.clock-${name.toString("hex")}.probe`);
		writeFileSync(existing, "a different reading");
		const now = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => now() + 180_000);
		const offset = await sharedClockOffset(directory);
		assert.equal(readFileSync(existing, "utf8"), "a different reading");
		assert.ok(Math.abs(offset + 180_000) < 10_000, `expected a filesystem reading; got ${offset}`);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

const MINUTE_MS = 60_000;

/** Writes empty files in `directory`, each stamped the given number of minutes before `now`. */
function stampedFiles(directory: string, now: number, ageInMinutes: Record<string, number>): void {
	for (const [name, minutes] of Object.entries(ageInMinutes)) {
		const path = join(directory, name);
		writeFileSync(path, "");
		const stamp = new Date(now - minutes * MINUTE_MS);
		utimesSync(path, stamp, stamp);
	}
}

test("a reading removes probes other readings left once they are over 10 minutes old by the filesystem's clock, and only files named like probes", async () => {
	io.withoutDeleteOnClose = true;
	const directory = mkdtempSync(join(tmpdir(), "clock-leftovers-"));
	try {
		stampedFiles(directory, Date.now(), {
			".clock-0123456789abcdef.probe": 11,
			".clock-fedcba9876543210.probe": 5,
			"x.clock-0123456789abcdef.probe": 11,
			".clock-0123456789abcdef.probe.kept": 11,
			".clock-a.probe": 11,
		});
		// This host's clock runs an hour ahead of the filesystem's, which ages are measured by.
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + 60 * MINUTE_MS);
		await sharedClockOffset(directory);
		assert.deepEqual(readdirSync(directory).sort(), [
			".clock-0123456789abcdef.probe.kept",
			".clock-a.probe",
			".clock-fedcba9876543210.probe",
			"x.clock-0123456789abcdef.probe",
		]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("reading the filesystem's time removes probes over 10 minutes old when this host's clock runs an hour behind", async () => {
	io.withoutDeleteOnClose = true;
	const directory = mkdtempSync(join(tmpdir(), "clock-leftovers-behind-"));
	try {
		stampedFiles(directory, Date.now(), {
			".clock-0123456789abcdef.probe": 11,
			".clock-fedcba9876543210.probe": 5,
		});
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() - 60 * MINUTE_MS);
		await sharedClockNow(directory);
		assert.deepEqual(readdirSync(directory), [".clock-fedcba9876543210.probe"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a folder's leftover probes are looked for at most once every 10 minutes by this process's clock", async () => {
	io.withoutDeleteOnClose = true;
	const directory = mkdtempSync(join(tmpdir(), "clock-sweep-interval-"));
	try {
		const start = Date.now();
		let time = start;
		vi.spyOn(Date, "now").mockImplementation(() => time);
		await sharedClockOffset(directory);
		stampedFiles(directory, start, { ".clock-0123456789abcdef.probe": 11 });

		time = start + 10 * MINUTE_MS - 1;
		await sharedClockOffset(directory);
		assert.deepEqual(readdirSync(directory), [".clock-0123456789abcdef.probe"]);

		time = start + 10 * MINUTE_MS;
		await sharedClockOffset(directory);
		assert.deepEqual(readdirSync(directory), []);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a reading in a folder whose names can't be listed still measures the filesystem's clock",
	async () => {
		io.withoutDeleteOnClose = true;
		const directory = mkdtempSync(join(tmpdir(), "clock-unlisted-"));
		try {
			// Files can be created and removed by name, but the folder can't be listed.
			chmodSync(directory, 0o300);
			const wall = Date.now.bind(Date);
			vi.spyOn(Date, "now").mockImplementation(() => wall() + 180_000);
			const offset = await sharedClockOffset(directory);
			assert.ok(Math.abs(offset + 180_000) < 10_000, `expected a filesystem reading; got ${offset}`);
		} finally {
			chmodSync(directory, 0o700);
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("a probe another process removed before it was read gives this process's own clock", async () => {
	io.withoutDeleteOnClose = true;
	const directory = mkdtempSync(join(tmpdir(), "clock-probe-removed-"));
	try {
		io.afterOpen = () => {
			for (const name of readdirSync(directory)) rmSync(join(directory, name), { force: true });
		};
		vi.spyOn(Date, "now").mockReturnValue(123_456);
		assert.equal(await sharedClockOffset(directory), 0);
		assert.equal(await sharedClockNow(directory), 123_456);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a probe that can't be closed gives this process's own clock, and the probe is still removed", async () => {
	io.withoutDeleteOnClose = true;
	const directory = mkdtempSync(join(tmpdir(), "clock-close-failed-"));
	try {
		io.closeError = Object.assign(new Error("i/o error"), { code: "EIO" });
		vi.spyOn(Date, "now").mockReturnValue(123_456);
		assert.equal(await sharedClockOffset(directory), 0);
		assert.equal(await sharedClockNow(directory), 123_456);
		assert.deepEqual(readdirSync(directory), []);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a reading whose probe name is taken twice in a row gives this process's own clock and leaves both files", async () => {
	io.withoutDeleteOnClose = true;
	const directory = mkdtempSync(join(tmpdir(), "clock-collision-twice-"));
	try {
		const taken = [Buffer.alloc(8, 0xab), Buffer.alloc(8, 0xac)];
		for (const name of taken)
			writeFileSync(join(directory, `.clock-${name.toString("hex")}.probe`), "another reading");
		names.push(...taken);
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + 180_000);
		assert.equal(await sharedClockOffset(directory), 0);
		assert.deepEqual(readdirSync(directory).sort(), [
			".clock-abababababababab.probe",
			".clock-acacacacacacacac.probe",
		]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

/**
 * A stand-in for the native module's Windows probe, so its handling runs on every platform: each reading is the next
 * of `steps` (an Error is thrown), every probe's monotonic clock reads `tick`, and removals are only recorded.
 */
function windowsStandIn(
	steps: ({ readonly mtimeMs: number; readonly sampledAtMs: number; readonly pending?: false } | null | Error)[],
	tick: number,
) {
	const calls: string[] = [];
	const removals: { readonly path: string; readonly beforeMs: number }[] = [];
	const binding = {
		windowsClockTick: () => tick,
		readWindowsClockProbe: async () => {
			calls.push("sample");
			const step = steps.shift() ?? null;
			if (step instanceof Error) throw step;
			if (step === null) return null;
			return {
				mtimeMs: step.mtimeMs,
				sampledAtMs: step.sampledAtMs,
				...(step.pending === false ? {} : { pending: { close: async () => void calls.push("close") } }),
			};
		},
		removeWindowsFileOlderThan: async (path: string, beforeMs: number) => {
			removals.push({ path, beforeMs });
		},
	};
	return { binding, calls, removals };
}

/** Runs `run` as on Windows with `binding` registered the way the native module registers itself there. */
async function onWindows(binding: object, run: () => Promise<void>, platform = "win32"): Promise<void> {
	const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const registration = Object.getOwnPropertyDescriptor(process, loadedKey);
	Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
	Object.defineProperty(process, loadedKey, { configurable: true, writable: true, value: new WeakRef(binding) });
	try {
		await run();
	} finally {
		Object.defineProperty(process, "platform", realPlatform);
		if (registration) Object.defineProperty(process, loadedKey, registration);
		else delete (process as unknown as Record<symbol, unknown>)[loadedKey];
	}
}

const MTIME = 5_000_000;
const SAMPLED_AT = 1_000;

test("on Windows the filesystem's time comes from the native probe, on its own monotonic clock, and the probe is closed", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-native-"));
	try {
		vi.spyOn(Date, "now").mockReturnValue(4_000_000);
		const now = windowsStandIn([{ mtimeMs: MTIME, sampledAtMs: SAMPLED_AT }], SAMPLED_AT + 250);
		const offset = windowsStandIn([{ mtimeMs: MTIME, sampledAtMs: SAMPLED_AT }], SAMPLED_AT + 250);
		await onWindows(now.binding, async () => {
			assert.equal(await sharedClockNow(directory), MTIME + 250);
		});
		await onWindows(offset.binding, async () => {
			assert.equal(await sharedClockOffset(directory), MTIME - 4_000_000);
		});
		assert.deepEqual(now.calls, ["sample", "close"]);
		assert.deepEqual(offset.calls, ["sample", "close"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("on Windows a native reading that holds no open probe is used as it is", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-native-closed-"));
	try {
		const native = windowsStandIn([{ mtimeMs: MTIME, sampledAtMs: SAMPLED_AT, pending: false }], SAMPLED_AT);
		await onWindows(native.binding, async () => {
			assert.equal(await sharedClockNow(directory), MTIME);
		});
		assert.deepEqual(native.calls, ["sample"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("on Windows a native probe name that is taken is tried once more with a new name", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-native-taken-"));
	try {
		const native = windowsStandIn([new Error("EEXIST"), { mtimeMs: MTIME, sampledAtMs: SAMPLED_AT }], SAMPLED_AT);
		await onWindows(native.binding, async () => {
			assert.equal(await sharedClockNow(directory), MTIME);
		});
		assert.deepEqual(native.calls, ["sample", "sample", "close"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("on Windows two taken native probe names, or any other native failure, give this process's own clock", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-native-failed-"));
	try {
		vi.spyOn(Date, "now").mockReturnValue(4_000_000);
		const reading = { mtimeMs: MTIME, sampledAtMs: SAMPLED_AT };
		const takenTwice = windowsStandIn([new Error("EEXIST"), new Error("EEXIST"), reading], SAMPLED_AT);
		await onWindows(takenTwice.binding, async () => {
			assert.equal(await sharedClockNow(directory), 4_000_000);
		});
		assert.deepEqual(takenTwice.calls, ["sample", "sample"]);

		const takenTwiceOffset = windowsStandIn([new Error("EEXIST"), new Error("EEXIST"), reading], SAMPLED_AT);
		await onWindows(takenTwiceOffset.binding, async () => {
			assert.equal(await sharedClockOffset(directory), 0);
		});

		const refused = windowsStandIn([new Error("EACCES"), reading], SAMPLED_AT);
		await onWindows(refused.binding, async () => {
			assert.equal(await sharedClockNow(directory), 4_000_000);
		});
		assert.deepEqual(refused.calls, ["sample"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("on Windows a native module without the probe falls back to an ordinary probe file", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-native-missing-"));
	try {
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + 180_000);
		const native = windowsStandIn([null], SAMPLED_AT);
		await onWindows(native.binding, async () => {
			const offset = await sharedClockOffset(directory);
			assert.ok(Math.abs(offset + 180_000) < 10_000, `expected a filesystem reading; got ${offset}`);
		});
		assert.deepEqual(native.calls, ["sample"]);
		assert.deepEqual(readdirSync(directory), []);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("on Windows under Bun 1.5, which has no libuv file operations, the native probe is not called and an ordinary probe file is", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-native-bun-"));
	const hadBun = Object.getOwnPropertyDescriptor(process.versions, "bun");
	const underBun = async (version: string, native: ReturnType<typeof windowsStandIn>) => {
		Object.defineProperty(process.versions, "bun", { value: version, configurable: true, enumerable: true });
		try {
			await onWindows(native.binding, async () => {
				const offset = await sharedClockOffset(directory);
				assert.ok(Math.abs(offset + 180_000) < 10_000, `expected a filesystem reading; got ${offset}`);
			});
		} finally {
			if (hadBun) Object.defineProperty(process.versions, "bun", hadBun);
			else delete (process.versions as Record<string, string | undefined>).bun;
		}
	};
	try {
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + 180_000);
		const bun15 = windowsStandIn([{ mtimeMs: MTIME, sampledAtMs: SAMPLED_AT }], SAMPLED_AT);
		await underBun("1.5.0", bun15);
		assert.deepEqual(bun15.calls, []);
		assert.deepEqual(readdirSync(directory), []);

		const bun14 = windowsStandIn([null], SAMPLED_AT);
		await underBun("1.4.5", bun14);
		assert.deepEqual(bun14.calls, ["sample"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("on Windows the ordinary probe that replaces a missing native one gets a second name only on the first try", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-native-missing-taken-"));
	try {
		const taken = Buffer.alloc(8, 0xab);
		writeFileSync(join(directory, `.clock-${taken.toString("hex")}.probe`), "another reading");
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + 180_000);

		// First try: the native module has no probe, and the ordinary probe's first name is taken.
		names.push(Buffer.alloc(8, 0x01), taken);
		const firstTry = windowsStandIn([null], SAMPLED_AT);
		await onWindows(firstTry.binding, async () => {
			const offset = await sharedClockOffset(directory);
			assert.ok(Math.abs(offset + 180_000) < 10_000, `expected a filesystem reading; got ${offset}`);
		});

		// Second try, after a taken native name: the ordinary probe's name is taken too, so the reading gives up.
		names.push(Buffer.alloc(8, 0x02), Buffer.alloc(8, 0x03), taken);
		const secondTry = windowsStandIn([new Error("EEXIST"), null], SAMPLED_AT);
		await onWindows(secondTry.binding, async () => {
			assert.equal(await sharedClockOffset(directory), 0);
		});
		assert.deepEqual(readdirSync(directory), [`.clock-${taken.toString("hex")}.probe`]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("on Windows leftover probes over 10 minutes old by the native clock are removed through the native module, which rechecks their age", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-native-leftovers-"));
	try {
		const now = Math.floor(Date.now());
		stampedFiles(directory, now, {
			".clock-0000000000000001.probe": 11,
			".clock-0000000000000002.probe": 10,
			".clock-0000000000000003.probe": 5,
		});
		const native = windowsStandIn([{ mtimeMs: now, sampledAtMs: SAMPLED_AT }], SAMPLED_AT);
		await onWindows(native.binding, async () => {
			assert.equal(await sharedClockNow(directory), now);
		});
		assert.deepEqual(native.removals, [
			{
				path: toNamespacedPath(join(directory, ".clock-0000000000000001.probe")),
				beforeMs: now - 10 * MINUTE_MS,
			},
		]);
		// Only the native module removes them: none is removed by name.
		assert.equal(readdirSync(directory).length, 3);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"on other platforms a registered Windows module is ignored and an ordinary probe file is used",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "clock-not-windows-"));
		try {
			const native = windowsStandIn([{ mtimeMs: MTIME, sampledAtMs: SAMPLED_AT }], SAMPLED_AT);
			await onWindows(
				native.binding,
				async () => {
					assert.notEqual(await sharedClockNow(directory), MTIME);
				},
				process.platform,
			);
			assert.deepEqual(native.calls, []);
			assert.deepEqual(io.calls.slice(0, 4), ["open", "close", "stat", "unlink"]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("a shared lock can be released and taken again", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-again-"));
	const slot = join(directory, "slot");
	try {
		const release = await lockShared(slot, { realpath: false });
		assert.ok(existsSync(`${slot}.lock`));
		await release();
		assert.ok(!existsSync(`${slot}.lock`));
		await (await lockShared(slot, { realpath: false }))();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a fresh lock another process holds is not taken over when this host's clock runs an hour ahead", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-skew-"));
	const slot = join(directory, "slot");
	let release: (() => Promise<void>) | undefined;
	try {
		// Another process took the lock just now, by the filesystem's clock.
		mkdirSync(`${slot}.lock`);
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + 60 * MINUTE_MS);
		await assert.rejects(
			async () => {
				release = await lockShared(slot, { realpath: false, stale: 60_000, retries: 0 });
			},
			{ code: "ELOCKED" },
		);
	} finally {
		await release?.();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a lock another process takes after a release is judged by this host's clock now, not by what was read of the released lock", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-retaken-"));
	const slot = join(directory, "slot");
	const lock = `${slot}.lock`;
	let release: (() => Promise<void>) | undefined;
	try {
		const released = await lockShared(slot, { realpath: false });
		const stamp = statSync(lock).mtime;
		await released();
		// Another process takes the lock with exactly the stamp the released one had, as a filesystem that stores
		// coarse times does, and then this host's clock is set an hour ahead.
		mkdirSync(lock);
		utimesSync(lock, stamp, stamp);
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + 60 * MINUTE_MS);
		await assert.rejects(
			async () => {
				release = await lockShared(slot, { realpath: false, stale: 60_000, retries: 0 });
			},
			{ code: "ELOCKED" },
		);
	} finally {
		await release?.();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a held lock whose folder another process removed is reported compromised", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-removed-"));
	const slot = join(directory, "slot");
	try {
		const compromised = Promise.withResolvers<NodeJS.ErrnoException>();
		const release = await lockShared(slot, {
			realpath: false,
			stale: 30_000,
			update: 1_000,
			onCompromised: compromised.resolve,
		});
		rmSync(`${slot}.lock`, { recursive: true });
		assert.equal((await compromised.promise).code, "ECOMPROMISED");
		await release().catch(() => {});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a holder whose refreshes the filesystem refuses gives the lock up once it is stale", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-refused-"));
	const slot = join(directory, "slot");
	try {
		const compromised = Promise.withResolvers<NodeJS.ErrnoException>();
		const release = await lockShared(slot, {
			realpath: false,
			stale: 2_000,
			update: 1_000,
			onCompromised: compromised.resolve,
		});
		io.utimesError = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		const timeout = setTimeout(() => compromised.reject(new Error("the lock was never given up")), 8_000);
		try {
			assert.equal((await compromised.promise).code, "ECOMPROMISED");
		} finally {
			clearTimeout(timeout);
		}
		await release().catch(() => {});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a holder keeps its lock across refreshes while this host's clock is stepped", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-stepped-"));
	const slot = join(directory, "slot");
	const lock = `${slot}.lock`;
	let release: (() => Promise<void>) | undefined;
	try {
		const wall = Date.now.bind(Date);
		let step = 0;
		vi.spyOn(Date, "now").mockImplementation(() => wall() + step);
		const compromised = Promise.withResolvers<void>();
		release = await lockShared(slot, {
			realpath: false,
			stale: 30_000,
			update: 1_000,
			onCompromised: (error) => compromised.reject(error),
		});
		const refreshed = Promise.withResolvers<void>();
		let refreshes = 0;
		io.afterUtimes = (path) => {
			if (path !== lock) return;
			refreshes += 1;
			// The clock steps between the first refresh and the second one, which first checks its stamp is its own.
			if (refreshes === 1) step = 5_000;
			if (refreshes === 2) refreshed.resolve();
		};
		await Promise.race([refreshed.promise, compromised.promise]);
	} finally {
		await release?.();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a refresh on a host whose clock runs an hour ahead stamps the lock in the filesystem's clock", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-refresh-stamp-"));
	const slot = join(directory, "slot");
	const lock = `${slot}.lock`;
	let release: (() => Promise<void>) | undefined;
	try {
		const wall = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => wall() + 60 * MINUTE_MS);
		const refreshed = Promise.withResolvers<void>();
		release = await lockShared(slot, { realpath: false, stale: 30_000, update: 1_000 });
		io.afterUtimes = (path) => {
			if (path === lock) refreshed.resolve();
		};
		await refreshed.promise;
		// Another process judges the lock by its stamp, read in the filesystem's clock.
		const age = wall() - statSync(lock).mtimeMs;
		assert.ok(Math.abs(age) < 10_000, `the refreshed lock is ${age} ms old by the filesystem's clock`);
	} finally {
		await release?.();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a holder whose lock folder another process removes right after a refresh reports the lock compromised", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-removed-after-refresh-"));
	const slot = join(directory, "slot");
	const lock = `${slot}.lock`;
	try {
		const compromised = Promise.withResolvers<NodeJS.ErrnoException>();
		const release = await lockShared(slot, {
			realpath: false,
			stale: 30_000,
			update: 1_000,
			onCompromised: compromised.resolve,
		});
		io.afterUtimes = (path) => {
			if (path === lock) rmSync(lock, { recursive: true, force: true });
		};
		assert.equal((await compromised.promise).code, "ECOMPROMISED");
		await release().catch(() => {});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a lock taken with removal callbacks is removed through `release` when released and through `stale` when stale", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clock-lock-removal-"));
	const slot = join(directory, "slot");
	const lock = `${slot}.lock`;
	try {
		const removed: string[] = [];
		const removal = {
			stale: async (path: string) => {
				removed.push(`stale ${path}`);
				rmSync(path, { recursive: true });
			},
			release: async (path: string) => {
				removed.push(`release ${path}`);
				rmSync(path, { recursive: true });
			},
		};
		await (await lockShared(slot, { realpath: false }, removal))();
		assert.deepEqual(removed, [`release ${lock}`]);

		mkdirSync(lock);
		const old = new Date(Date.now() - 60 * MINUTE_MS);
		utimesSync(lock, old, old);
		await (await lockShared(slot, { realpath: false, stale: 10_000 }, removal))();
		assert.deepEqual(removed, [`release ${lock}`, `stale ${lock}`, `release ${lock}`]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
