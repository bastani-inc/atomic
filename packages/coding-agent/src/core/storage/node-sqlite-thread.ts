import { Worker } from "node:worker_threads";
import { startupNodeOptions } from "@bastani/atomic-codemode/node-options";
import { EVAL_WORKER_BUILTIN } from "../../utils/worker-threads.js";
import type { SqliteRow, SqliteStatement, SqliteValue } from "./database.js";
import { sqliteDialect } from "./dialect.js";
import type { SequencedStatement, SqliteSequence } from "./statement-sequence.js";

/**
 * A node:sqlite connection that runs on a worker thread of its own (#5376). The thread owns the `DatabaseSync`; the
 * calling thread sends it one request at a time and receives each answer as a message, so no statement, lock wait or
 * synced commit runs on the caller's event loop. SQLite's busy handler waits on the connection's own thread, so a
 * statement waiting for a lock that another connection of the same process holds never stops that connection from
 * finishing.
 */
const CONNECTION_SOURCE = `
${EVAL_WORKER_BUILTIN}
const { parentPort, workerData } = builtin("node:worker_threads");
const fs = builtin("node:fs");
const pathMod = builtin("node:path");
const { createRequire } = builtin("node:module");
process.emitWarning = () => {};
const { DatabaseSync } = builtin("node:sqlite");
const { statSync } = fs;
let database;
let walPath;
let lastWalSize = -1n;
let lastWalMtimeNs = -1n;
const WAL_SIZE_LIMIT_BYTES = BigInt(workerData.walSizeLimit);
const CHECKPOINT_AFTER = new Set(["exec", "run", "get", "all", "begin", "sequence"]);
let holderFd;
let holderActive = false;
let writersDir;
let lastFreed = false;
let lastHasWaiters;
let pendingHolderError;
const HOLDER_FREE = "free " + "0".repeat(15) + "\\n";
let cachedNatives;
let heldOpenLock;
let workerHolderFile;

function loadNatives(nativePath) {
	if (cachedNatives === undefined) cachedNatives = createRequire(nativePath)(nativePath);
	return cachedNatives;
}

function isDirectoryHeld(dir) {
	if (dir === undefined) return true;
	try {
		const stats = fs.statSync(dir.path, { bigint: true });
		if (!stats.isDirectory()) return false;
		const id = process.platform === "win32"
			? stats.dev + ":" + stats.ino + ":" + stats.birthtimeNs
			: stats.dev + ":" + stats.ino;
		return id === dir.identity;
	} catch {
		return false;
	}
}

function requireDirectoryHeld(dir) {
	if (!isDirectoryHeld(dir)) throw new Error(dir.path + " was removed");
}

function isMissingCode(error) {
	return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

function isVanishedEntry(error) {
	return isMissingCode(error) || (error?.code === "EPERM" && process.platform === "win32");
}

function workerHolderPid(name) {
	const match = /^(\\d+)-/.exec(name);
	if (match === null) return undefined;
	const pid = Number(match[1]);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function workerProcessAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code !== "ESRCH";
	}
}

function closeWorkerHolderFile() {
	const current = workerHolderFile;
	if (current === undefined) return;
	workerHolderFile = undefined;
	if (holderFd === current.fd) holderFd = undefined;
	try {
		fs.closeSync(current.fd);
	} catch {
		// Already closed or invalid; never retry closing this numeric descriptor.
	} finally {
		if (isDirectoryHeld(current.dir)) {
			try {
				fs.unlinkSync(current.path);
			} catch {
				// Missing or unremovable holder file must never report the descriptor as still open.
			}
		}
	}
}

function releaseWorkerOpenLock() {
	const current = heldOpenLock;
	if (current === undefined) return;
	heldOpenLock = undefined;
	current.lock.release();
	let natives;
	try {
		natives = loadNatives(current.nativePath);
	} catch {
		return;
	}
	if (!isDirectoryHeld(current.dir)) return;
	try {
		const exclusive = natives.tryAdvisoryLock(current.path, 0);
		if (exclusive !== null) {
			try {
				if (isDirectoryHeld(current.dir)) fs.rmSync(current.path, { force: true });
			} finally {
				exclusive.release();
			}
		}
	} catch {}
}

function hasWriters(dir) {
	if (!fs.existsSync(dir)) return false;
	try {
		return fs.readdirSync(dir).length > 0;
	} catch (error) {
		return error?.code !== "ENOENT";
	}
}

function writeHolder(record) {
	if (holderFd === undefined) return;
	try {
		fs.writeSync(holderFd, record, 0, "utf8");
	} catch (error) {
		holderFd = undefined;
		pendingHolderError ??= failure(error);
	}
}

function holderLine(prefix) {
	return prefix + " " + String(Date.now()).padStart(15, "0") + "\\n";
}

const STANDARD_ERRORS = [Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError];
// Bun stamps every error with where it was thrown; the caller's copy gets its own.
const LOCATION_FIELDS = new Set(["stack", "message", "line", "column", "originalLine", "originalColumn", "sourceURL"]);

// An object's own fields that hold plain values, with their enumerability.
function fieldsOf(object, skip) {
	const fields = [];
	for (const key of Object.getOwnPropertyNames(object)) {
		if (skip.has(key)) continue;
		const descriptor = Object.getOwnPropertyDescriptor(object, key);
		const value = descriptor?.value;
		if (value === null || (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean" && typeof value !== "bigint")) continue;
		fields.push([key, value, descriptor.enumerable === true]);
	}
	return fields;
}

// A thrown error as it crosses to the caller: the standard constructor it descends from, its message, and its own
// fields with their enumerability. A runtime's error class of its own between the error and that constructor (Bun's
// node:sqlite errors have one holding name, code and toString) is described by its fields and whether it has a
// toString of its own, and how it shows.
function failure(error) {
	if (!(error instanceof Error)) return { constructor: "Error", message: String(error), fields: [] };
	let standard = Object.getPrototypeOf(error);
	let between;
	while (standard !== null && !STANDARD_ERRORS.some((each) => each.prototype === standard)) {
		if (between === undefined) {
			const toString = Object.getOwnPropertyDescriptor(standard, "toString");
			between = {
				fields: fieldsOf(standard, new Set(["constructor", "message"])),
				...(typeof toString?.value === "function" ? { toString: { enumerable: toString.enumerable === true } } : {}),
			};
		}
		standard = Object.getPrototypeOf(standard);
	}
	return {
		constructor: standard === null ? "Error" : standard.constructor.name,
		message: String(error.message),
		fields: fieldsOf(error, LOCATION_FIELDS),
		...(between === undefined ? {} : { between }),
	};
}

const prepared = new Map();

function statement(sql) {
	const cached = prepared.get(sql);
	if (cached !== undefined) {
		prepared.delete(sql);
		prepared.set(sql, cached);
		return cached;
	}
	const made = database.prepare(sql);
	made.setReadBigInts(true);
	prepared.set(sql, made);
	if (prepared.size > workerData.statementCacheSize) prepared.delete(prepared.keys().next().value);
	return made;
}

function value(each) {
	if (typeof each === "bigint") return each >= -BigInt(Number.MAX_SAFE_INTEGER) && each <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(each) : each;
	// A copy of its own: a view of a larger buffer would send the whole buffer.
	return each instanceof Uint8Array ? new Uint8Array(each) : each;
}

// Rows cross as their column names and one array of values each, in the order the driver gives a row's fields.
function table(rows) {
	if (rows.length === 0) return { columns: [], values: [] };
	const columns = Object.keys(rows[0]);
	return { columns, values: rows.map((row) => columns.map((column) => value(row[column]))) };
}

// Apple's SQLite, which Bun loads on macOS unless Atomic ships its own, refuses the first read of a WAL-mode file whose
// -wal the last connection to close removed, with SQLITE_CANTOPEN (code 14), where stock SQLite creates the -wal. So
// there a read-only open reads once, and on that refusal creates the empty -wal, as SQLite creates a writer's:
// exclusively, so whatever is at its path already, a link included, is neither opened nor changed but left to SQLite,
// and with the database file's permissions on the file it created. Then it reads again, and a second refusal is the
// open's. Both reads wait for another connection's lock up to the open's busy timeout. The database file itself is
// never opened outside SQLite: closing that descriptor would end every SQLite lock this process holds on it. Any other
// failure of the first read is left to the reads that follow, as without it.
const REFUSES_MISSING_WAL = process.platform === "darwin" && process.versions.bun !== undefined;
const FIRST_READ = "SELECT 1 FROM sqlite_master LIMIT 1";

function readFirst(location) {
	try {
		database.exec(FIRST_READ);
		return;
	} catch (error) {
		if (error?.errcode !== 14) return;
		try {
			const mode = statSync(location).mode & 0o777;
			const created = fs.openSync(location + "-wal", "wx", mode);
			try {
				if ((fs.fstatSync(created).mode & 0o777) !== mode) fs.fchmodSync(created, mode);
			} finally {
				fs.closeSync(created);
			}
		} catch (creating) {
			if (creating?.code !== "EEXIST") throw error;
		}
	}
	database.exec(FIRST_READ);
}

const handlers = {
	heldAcquireOpenLock: (request) => {
		const natives = loadNatives(request.nativePath);
		requireDirectoryHeld(request.dir);
		const lock = natives.trySharedAdvisoryLock(request.lockPath, 0);
		if (lock === null) return "busy";
		if (!isDirectoryHeld(request.dir)) {
			lock.release();
			throw new Error(request.dir.path + " was removed");
		}
		if (heldOpenLock !== undefined) {
			try { heldOpenLock.lock.release(); } catch {}
		}
		heldOpenLock = { lock, path: request.lockPath, dir: request.dir, nativePath: request.nativePath };
		return "acquired";
	},
	heldReleaseOpenLock: () => {
		releaseWorkerOpenLock();
	},
	heldEnsureDatabaseFile: (request) => {
		requireDirectoryHeld(request.dir);
		let identity;
		try {
			const fd = fs.openSync(
				request.targetFile,
				fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL,
				0o600,
			);
			try {
				if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
				const stats = fs.fstatSync(fd, { bigint: true });
				if (stats.ino !== 0n) identity = stats.dev + ":" + stats.ino;
			} finally {
				fs.closeSync(fd);
			}
		} catch (error) {
			if (error?.code !== "EEXIST") {
				if (!isDirectoryHeld(request.dir)) throw new Error(request.dir.path + " was removed");
				throw error;
			}
			try {
				const stats = fs.statSync(request.targetFile, { bigint: true });
				if (stats.ino !== 0n) identity = stats.dev + ":" + stats.ino;
			} catch (statError) {
				if (!isDirectoryHeld(request.dir)) throw new Error(request.dir.path + " was removed");
				throw statError;
			}
		}
		requireDirectoryHeld(request.dir);
		if (identity !== undefined) {
			let current;
			try {
				current = fs.statSync(request.targetFile, { bigint: true });
			} catch (error) {
				if (isMissingCode(error)) throw new Error(request.targetFile + " was replaced while opening");
				throw error;
			}
			if (current.ino === 0n || current.dev + ":" + current.ino !== identity) {
				throw new Error(request.targetFile + " was replaced while opening");
			}
		}
		return identity ?? null;
	},
	heldFs: (request) => {
		const { op, dir } = request;
		if (op === "mkdir") {
			requireDirectoryHeld(dir);
			try {
				fs.mkdirSync(request.target);
			} catch (error) {
				if (error?.code !== "EEXIST") throw error;
			}
			requireDirectoryHeld(dir);
			return undefined;
		}
		if (op === "writeEntry") {
			requireDirectoryHeld(dir);
			try {
				fs.writeFileSync(request.target, "", { flag: request.flag });
			} catch (error) {
				if (!isMissingCode(error)) throw error;
				requireDirectoryHeld(dir);
				try {
					fs.mkdirSync(pathMod.dirname(request.target));
				} catch (mkdirError) {
					if (mkdirError?.code !== "EEXIST") throw mkdirError;
				}
				requireDirectoryHeld(dir);
				fs.writeFileSync(request.target, "", { flag: request.flag });
			}
			requireDirectoryHeld(dir);
			return undefined;
		}
		if (op === "unlink") {
			if (!isDirectoryHeld(dir)) return false;
			fs.unlinkSync(request.target);
			return true;
		}
		if (op === "utimes") {
			requireDirectoryHeld(dir);
			const at = new Date(request.timeMs);
			fs.utimesSync(request.target, at, at);
			return true;
		}
		if (op === "openHolder") {
			closeWorkerHolderFile();
			const removalFailures = [];
			requireDirectoryHeld(dir);
			try {
				fs.mkdirSync(request.holderDir);
			} catch (error) {
				if (error?.code !== "EEXIST") throw error;
			}
			requireDirectoryHeld(dir);
			for (const name of fs.readdirSync(request.holderDir)) {
				const pid = workerHolderPid(name);
				if (pid === undefined || workerProcessAlive(pid)) continue;
				if (!isDirectoryHeld(dir)) throw new Error(dir.path + " was removed");
				try {
					fs.unlinkSync(pathMod.join(request.holderDir, name));
				} catch (error) {
					if (!isVanishedEntry(error)) removalFailures.push(failure(error));
				}
			}
			requireDirectoryHeld(dir);
			const fd = fs.openSync(request.target, "w");
			if (!isDirectoryHeld(dir)) {
				try { fs.closeSync(fd); } catch {}
				throw new Error(dir.path + " was removed");
			}
			workerHolderFile = { fd, path: request.target, dir };
			holderFd = fd;
			return { removalFailures };
		}
		if (op === "writeHolder") {
			if (workerHolderFile === undefined) return undefined;
			fs.writeSync(workerHolderFile.fd, request.record, 0, "utf8");
			return undefined;
		}
		if (op === "closeAndUnlinkHolder") {
			closeWorkerHolderFile();
			return undefined;
		}
		throw new Error("Unknown heldFs op: " + String(op));
	},
	open: (request) => {
		if (request.heldDir !== undefined) requireDirectoryHeld(request.heldDir);
		database = new DatabaseSync(request.path, { readOnly: request.readOnly });
		if (request.heldDir !== undefined && !isDirectoryHeld(request.heldDir)) {
			database.close();
			database = undefined;
			throw new Error(request.heldDir.path + " was removed");
		}
		const location = database.location();
		if (request.readOnly && REFUSES_MISSING_WAL && typeof location === "string" && location.length > 0) {
			// Its reads wait for another connection's lock as long as the caller's configured reads would.
			if (typeof request.busyTimeoutMs === "number")
				database.exec("PRAGMA busy_timeout=" + Math.max(0, Math.trunc(request.busyTimeoutMs)));
			readFirst(location);
		}
		if (!request.readOnly && typeof location === "string" && location.length > 0) {
			walPath = location + "-wal";
			lastWalSize = -1n;
			lastWalMtimeNs = -1n;
			database.exec(
				"PRAGMA wal_autocheckpoint=" +
					workerData.walAutoCheckpoint +
					"; PRAGMA journal_size_limit=" +
					workerData.walSizeLimit,
			);
		}
		return location;
	},
	exec: (request) => {
		database.exec(request.sql);
	},
	run: (request) => ({ changes: Number(statement(request.sql).run(...request.params).changes) }),
	get: (request) => {
		const row = statement(request.sql).get(...request.params);
		return row === undefined ? undefined : table([row]);
	},
	all: (request) => table(statement(request.sql).all(...request.params)),
	// A read transaction's start: BEGIN, then its leading reads, in one request. A BEGIN that fails fails the request and
	// leaves no transaction. The reads answer up to the first that fails, which, with the ones after it, the caller then
	// sends on its own in the same transaction, so it fails or answers there as it always would.
	read: (request) => {
		database.exec("BEGIN");
		const answers = [];
		for (const { sql, params } of request.statements) {
			try {
				answers.push(table(statement(sql).all(...params)));
			} catch {
				break;
			}
		}
		return answers;
	},
	// A read transaction's end, which its caller does not wait for: COMMIT, or ROLLBACK where COMMIT fails, so the
	// connection is never left inside it.
	endRead: () => {
		try {
			database.exec("COMMIT");
		} catch (error) {
			try {
				database.exec("ROLLBACK");
			} catch {}
			throw error;
		}
	},
	// One non-blocking BEGIN IMMEDIATE, the connection's busy timeout restored before answering, then the transaction's
	// leading statements, if any, in the same request. When writersDir and checkQueue are given, checks the
	// writers' queue directory first and returns { contended: true } without taking the lock if entries are present
	// (or the directory cannot be listed). When holderFd is given, writes the connection's holder record in place
	// around taking and releasing the lock.
	begin: (request) => {
		if (request.writersDir !== undefined) writersDir = request.writersDir;
		if ("holderFd" in request && workerHolderFile === undefined) holderFd = request.holderFd;
		if (request.checkQueue === true && writersDir !== undefined && hasWriters(writersDir)) {
			return { contended: true };
		}
		writeHolder(holderLine("want"));
		// The file's lock word (see FREE in node-sqlite-file-gate.ts): taken before BEGIN, after waiting here for a
		// statement the calling thread runs meanwhile; settleLock gives it back once the transaction ended.
		if (request.lockState !== undefined) {
			const state = new Int32Array(request.lockState);
			for (;;) {
				const found = Atomics.compareExchange(state, 0, 0, request.lockTag * 4 + 2);
				if (found === 0) break;
				// Anything but a statement of the calling thread (1) is another holder: a lock taken, as BEGIN would find.
				if (found !== 1)
					throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" });
				Atomics.wait(state, 0, 1, 50);
			}
			Atomics.notify(state, 0);
			lockState = { state, held: request.lockTag * 4 + 3 };
		}
		const configured = Number(database.prepare("PRAGMA busy_timeout").get()?.timeout ?? 0);
		database.exec("PRAGMA busy_timeout=0");
		let began = false;
		try {
			database.exec("BEGIN IMMEDIATE");
			began = true;
			holderActive = true;
		} finally {
			try {
				database.exec("PRAGMA busy_timeout=" + configured);
			} catch (restoreFailure) {
				if (began) database.exec("ROLLBACK");
				throw restoreFailure;
			}
		}
		const result = request.statements === undefined ? undefined : lead(request.statements);
		if (inTransaction()) writeHolder(holderLine("held"));
		return result;
	},
	lead: (request) => lead(request.statements),
	// \`repeat\`, then each statement, in one request: the statements the caller would send one at a time, in the same
	// order, each prepared when it is reached. The caller's abort flag is read where the caller would check its signal.
	sequence: (request) => {
		const abort = request.abort === undefined ? undefined : new Int32Array(request.abort);
		const aborted = () => abort !== undefined && Atomics.load(abort, 0) !== 0;
		let repeated = 0;
		if (request.repeat !== undefined) {
			const { statement: repeat, times, minChanges } = request.repeat;
			while (repeated < times) {
				if (aborted()) return { aborted: true };
				const before = Number(statement("SELECT total_changes() AS changes").get().changes);
				statement(repeat.sql).run(...repeat.params);
				const after = Number(statement("SELECT total_changes() AS changes").get().changes);
				if (after - before < minChanges) break;
				repeated++;
			}
		}
		for (const { sql, params, script } of request.statements) {
			if (aborted()) return { aborted: true };
			if (script === true) database.exec(sql);
			else statement(sql).run(...params);
		}
		return { repeated };
	},
	dataVersion: () => Number(database.prepare("PRAGMA data_version").get()?.data_version ?? 0),
	now: () => Number(database.prepare(workerData.nowSql).get().now),
	jsonbExtract: () => {
		try {
			statement("SELECT jsonb_extract('[]', '$')");
			return true;
		} catch (error) {
			if (error instanceof Error && error.message === "no such function: jsonb_extract") return false;
			throw error;
		}
	},
	close: () => {
		closeWorkerHolderFile();
		prepared.clear();
		walPath = undefined;
		database?.close();
		database = undefined;
		releaseWorkerOpenLock();
		globalThis.Bun?.gc?.(true);
	},
};

// A write transaction's leading statements, run in order once BEGIN IMMEDIATE took the lock: each answers with its rows
// and the rows it changed, as all and run would, up to the first that fails; nothing after it runs. The answer says
// whether the transaction is still open after that failure: SQLite rolls back only the statement for most failures, and
// the whole transaction for a few (a full disk, an I/O error). A script answers nothing.
function lead(statements) {
	const answers = [];
	for (const { sql, params, script } of statements) {
		try {
			if (script === true) {
				database.exec(sql);
				answers.push({ columns: [], values: [], changes: 0 });
				continue;
			}
			const rows = table(statement(sql).all(...params));
			answers.push({ ...rows, changes: Number(statement("SELECT changes() AS changes").get().changes) });
		} catch (error) {
			return { answers, failure: failure(error), open: database.isTransaction === true };
		}
	}
	return { answers };
}

// The file's lock word while this connection takes or holds the lock: held while a transaction is open on it, given
// back (and the waiting threads woken) once none is, before the request that ended it is answered.
let lockState;

function inTransaction() {
	try {
		return database?.isTransaction === true;
	} catch {
		return false;
	}
}

function settleLock() {
	const open = inTransaction();
	if (lockState !== undefined) {
		const { state, held } = lockState;
		if (open) {
			if (Atomics.compareExchange(state, 0, held - 1, held) === held - 1) Atomics.notify(state, 0);
		} else {
			lockState = undefined;
			if (Atomics.compareExchange(state, 0, held, 0) === held || Atomics.compareExchange(state, 0, held - 1, 0) === held - 1)
				Atomics.notify(state, 0);
		}
	}
	if (holderActive && !open) {
		holderActive = false;
		writeHolder(HOLDER_FREE);
		lastFreed = true;
		lastHasWaiters = writersDir !== undefined && fs.existsSync(writersDir);
	}
}

function handle(request) {
	try {
		return handlers[request.kind](request);
	} finally {
		settleLock();
	}
}

function maybeCheckpoint(kind) {
	if (walPath === undefined || database === undefined || !CHECKPOINT_AFTER.has(kind)) return;
	try {
		if (database.isTransaction !== false) return;
		const stat = statSync(walPath, { bigint: true, throwIfNoEntry: false });
		if (stat === undefined) {
			lastWalSize = -1n;
			lastWalMtimeNs = -1n;
			return;
		}
		if (stat.size <= WAL_SIZE_LIMIT_BYTES) {
			lastWalSize = stat.size;
			lastWalMtimeNs = stat.mtimeNs;
			return;
		}
		if (stat.size === lastWalSize && stat.mtimeNs === lastWalMtimeNs) return;
		lastWalSize = stat.size;
		lastWalMtimeNs = stat.mtimeNs;
		database.exec("PRAGMA wal_checkpoint(PASSIVE)");
	} catch {}
}

parentPort.on("message", (request) => {
	let answered = false;
	lastFreed = false;
	lastHasWaiters = undefined;
	pendingHolderError = undefined;
	try {
		const value = handle(request);
		const reply = { id: request.id, value, tx: inTransaction() };
		if (lastFreed) reply.freed = true;
		if (lastHasWaiters !== undefined) reply.hasWaiters = lastHasWaiters;
		if (pendingHolderError !== undefined) reply.holderError = pendingHolderError;
		parentPort.postMessage(reply);
		answered = true;
	} catch (error) {
		const reply = { id: request.id, failure: failure(error), tx: inTransaction() };
		if (lastFreed) reply.freed = true;
		if (lastHasWaiters !== undefined) reply.hasWaiters = lastHasWaiters;
		if (pendingHolderError !== undefined) reply.holderError = pendingHolderError;
		parentPort.postMessage(reply);
	}
	if (answered) maybeCheckpoint(request.kind);
});
`;

/**
 * Statements sent as one request (see `SqliteSequence`). `abort` holds one `Int32` the caller sets to non-zero when its
 * signal aborts: the thread reads it before each run of `repeat` and before each statement.
 */
export interface SequenceRequest {
	readonly kind: "sequence";
	readonly repeat?: SqliteSequence["repeat"];
	readonly statements: readonly SequencedStatement[];
	readonly abort?: SharedArrayBuffer;
}

/**
 * What a sequence request is answered with: how many runs of `repeat` changed `minChanges` rows or more, or that it
 * stopped because the caller's signal aborted.
 */
export type SequenceAnswer = { readonly repeated: number } | { readonly aborted: true };

/** Directory path and OS identity checked off-thread immediately before and after held-directory mutations. */
export interface HeldDirectoryIdentity {
	readonly path: string;
	readonly identity: string;
}

/** Off-thread held-directory filesystem operations executed on the connection thread with directory-identity verification. */
export type HeldFsRequest =
	| { readonly kind: "heldFs"; readonly op: "mkdir"; readonly dir: HeldDirectoryIdentity; readonly target: string }
	| {
			readonly kind: "heldFs";
			readonly op: "writeEntry";
			readonly dir: HeldDirectoryIdentity;
			readonly target: string;
			readonly flag: "wx" | "w";
	  }
	| { readonly kind: "heldFs"; readonly op: "unlink"; readonly dir: HeldDirectoryIdentity; readonly target: string }
	| {
			readonly kind: "heldFs";
			readonly op: "utimes";
			readonly dir: HeldDirectoryIdentity;
			readonly target: string;
			readonly timeMs: number;
	  }
	| {
			readonly kind: "heldFs";
			readonly op: "openHolder";
			readonly dir: HeldDirectoryIdentity;
			readonly holderDir: string;
			readonly target: string;
	  }
	| {
			readonly kind: "heldFs";
			readonly op: "writeHolder";
			readonly record: string;
	  }
	| {
			readonly kind: "heldFs";
			readonly op: "closeAndUnlinkHolder";
	  };

/** Answer returned by a `heldFs` `openHolder` request on the connection thread (descriptor remains worker-owned). */
export interface HeldOpenHolderAnswer {
	readonly removalFailures: readonly Error[];
}

interface HeldOpenHolderWire {
	readonly removalFailures: readonly ConnectionFailure[];
}

/** What a connection's thread is asked to do; each request is answered once, in the order it was sent. */
export type ConnectionRequest =
	| {
			readonly kind: "heldAcquireOpenLock";
			readonly dir: HeldDirectoryIdentity;
			readonly lockPath: string;
			readonly nativePath: string;
	  }
	| { readonly kind: "heldReleaseOpenLock" }
	| {
			readonly kind: "heldEnsureDatabaseFile";
			readonly dir: HeldDirectoryIdentity;
			readonly targetFile: string;
	  }
	| HeldFsRequest
	| {
			readonly kind: "open";
			readonly path: string;
			readonly readOnly: boolean;
			/** The connection's busy timeout, set before the open reads anything (see `readFirst`). */
			readonly busyTimeoutMs?: number;
			/** Directory identity verified on the worker thread immediately before and after opening SQLite. */
			readonly heldDir?: HeldDirectoryIdentity;
	  }
	| { readonly kind: "exec"; readonly sql: string }
	| { readonly kind: "run" | "get" | "all"; readonly sql: string; readonly params: readonly SqliteValue[] }
	| BeginRequest
	| LeadRequest
	| { readonly kind: "dataVersion" | "now" | "jsonbExtract" | "close" }
	| ReadTransactionRequest
	| SequenceRequest;

/**
 * One non-blocking `BEGIN IMMEDIATE`, then, once it took the lock, `statements`, the transaction's leading statements, in
 * the same request (#6560): see the thread's `begin` and `lead`. `lockState` and `lockTag` are the file's lock word and
 * this connection's tag in it (see `node-sqlite-file-gate.ts`).
 */
export interface BeginRequest {
	readonly kind: "begin";
	readonly lockState?: SharedArrayBuffer;
	readonly lockTag?: number;
	readonly statements?: readonly SequencedStatement[];
	/** Open descriptor of this connection's write-lock holder record, written synchronously on the connection thread. */
	readonly holderFd?: number;
	/** Path of the cross-process writers'-queue directory, checked on the connection thread. */
	readonly writersDir?: string;
	/** When true, return `{ contended: true }` without taking the lock if `writersDir` has entries or cannot be listed. */
	readonly checkQueue?: boolean;
}

/** Returned by a `begin` request with `checkQueue: true` when the writers' queue directory is non-empty or unreadable. */
export interface BeginContendedAnswer {
	readonly contended: true;
}

/**
 * Statements run in one request inside an open transaction, such as a group-commit member's `SAVEPOINT` with its
 * leading statements (#6706): see the thread's `lead`.
 */
export interface LeadRequest {
	readonly kind: "lead";
	readonly statements: readonly SequencedStatement[];
}

/**
 * What a `begin` request with statements is answered with: each statement's rows and the rows it changed, in order, up
 * to the first that failed, that one's failure, and whether the transaction was still open after it; nothing after it
 * ran.
 */
export interface LeadAnswer {
	readonly answers: readonly { readonly rows: SqliteRow[]; readonly changes: number }[];
	readonly failure?: Error;
	readonly open?: boolean;
}

/**
 * A read-only transaction's start with its leading reads, and its end, which only a connection on a thread of its own
 * is sent: see the thread's `read` and `endRead`.
 */
export type ReadTransactionRequest =
	| { readonly kind: "read"; readonly statements: readonly SqliteStatement[] }
	| { readonly kind: "endRead" };

/** Rows as they cross from a connection's thread: the column names, then each row's values in their order. */
interface RowTable {
	readonly columns: readonly string[];
	readonly values: readonly (readonly SqliteValue[])[];
}

/** A `LeadAnswer` as it crosses, before rows and the failure are rebuilt. */
interface LeadTable {
	readonly answers: readonly (RowTable & { readonly changes: number })[];
	readonly failure?: ConnectionFailure;
	readonly open?: boolean;
}

/** What a request's answer carries as it crosses, before rows are rebuilt. */
type ConnectionValue =
	| RowTable
	| readonly RowTable[]
	| LeadTable
	| BeginContendedAnswer
	| HeldOpenHolderWire
	| { readonly changes: number }
	| SequenceAnswer
	| string
	| number
	| boolean
	| null
	| undefined;

/**
 * What a request is answered with: `get` a row or undefined, `all` rows, `read` the rows of each leading read up to
 * the first that failed, `run` the changes, `sequence` a `SequenceAnswer`, `open` the location, `dataVersion` and `now`
 * a number, `jsonbExtract` a boolean, the others undefined.
 */
export type ConnectionAnswer =
	| SqliteRow
	| SqliteRow[]
	| SqliteRow[][]
	| LeadAnswer
	| BeginContendedAnswer
	| HeldOpenHolderAnswer
	| { readonly changes: number }
	| SequenceAnswer
	| string
	| number
	| boolean
	| null
	| undefined;

/** An own field that holds a plain value: its key, value and enumerability. */
type ConnectionField = readonly [string, string | number | boolean | bigint, boolean];

/** A failure as it crosses from a connection's thread; see `failure` in the thread's source. */
interface ConnectionFailure {
	readonly constructor: string;
	readonly message: string;
	readonly fields: readonly ConnectionField[];
	readonly between?: {
		readonly fields: readonly ConnectionField[];
		readonly toString?: { readonly enumerable: boolean };
	};
}

interface ConnectionReply {
	readonly id: number;
	readonly value?: ConnectionValue;
	readonly failure?: ConnectionFailure;
	readonly tx?: boolean;
	readonly freed?: boolean;
	readonly hasWaiters?: boolean;
	readonly holderError?: ConnectionFailure;
}

const STANDARD_ERRORS: Readonly<Record<string, ErrorConstructor>> = {
	Error,
	TypeError,
	RangeError,
	SyntaxError,
	ReferenceError,
	EvalError,
	URIError,
};

/** One prototype per runtime error class seen, by what it holds: see `connectionError`. */
const betweenPrototypes = new Map<string, object>();

/** How a runtime's error class of its own shows an error, as Bun's do: `TypeError [ERR_INVALID_ARG_VALUE]: …`. */
function showWithCode(this: Error & { readonly code?: unknown }): string {
	return `${this.name} [${String(this.code)}]: ${this.message}`;
}

function betweenPrototype(base: ErrorConstructor, between: NonNullable<ConnectionFailure["between"]>): object {
	const key = JSON.stringify([
		base.name,
		between.fields.map(([field, value, enumerable]) => [field, String(value), enumerable]),
		between.toString,
	]);
	let prototype = betweenPrototypes.get(key);
	if (prototype === undefined) {
		const created: object = Object.create(base.prototype);
		for (const [field, value, enumerable] of between.fields)
			Object.defineProperty(created, field, { value, enumerable, writable: true, configurable: true });
		if (between.toString !== undefined)
			Object.defineProperty(created, "toString", {
				value: showWithCode,
				enumerable: between.toString.enumerable,
				writable: true,
				configurable: true,
			});
		betweenPrototypes.set(key, created);
		prototype = created;
	}
	return prototype;
}

/**
 * The driver's error, rebuilt on the calling thread as the driver threw it: an instance of the same standard error
 * class with the same message, and the same own fields (`code`, `errcode`, `errstr` for SQLite's errors) with the same
 * enumerability. A runtime's own error class between them is stood in for by a prototype that holds the same fields and
 * shows the error the same way.
 */
function connectionError(failure: ConnectionFailure): Error {
	const base = STANDARD_ERRORS[failure.constructor] ?? Error;
	const error = new base(failure.message);
	if (failure.between !== undefined) Object.setPrototypeOf(error, betweenPrototype(base, failure.between));
	for (const [key, value, enumerable] of failure.fields)
		Object.defineProperty(error, key, { value, enumerable, writable: true, configurable: true });
	return error;
}

/** The rows of `table`, each a plain object built the way the calling-thread connection builds them. */
function rowsOf(table: RowTable): SqliteRow[] {
	const { columns, values } = table;
	return values.map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index] as SqliteValue])));
}

interface Waiter {
	readonly resolve: (value: ConnectionValue) => void;
	readonly reject: (error: unknown) => void;
}

/** Thrown for a request to a connection whose thread is gone: closed, or lost to an error or an exit. */
export class ConnectionThreadEndedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConnectionThreadEndedError";
	}
}

/** Options that make every worker thread run code of the user's: a preload or a module loader. */
const WORKER_CODE_OPTIONS = new Set(["--require", "-r", "--import", "--loader", "--experimental-loader"]);

/** The thread `startSpare` started for the next open, until an open takes it or `releaseSpare` ends it. */
let spare: ThreadConnection | undefined;

/** How many prepared statements a connection keeps for reuse, least recently used first out. */
export const STATEMENT_CACHE_SIZE = 256;

/** Safety-net automatic WAL checkpoint threshold in pages on writable file connections. */
const WAL_AUTO_CHECKPOINT = 10_000;
/** Target write-ahead log size limit in bytes (4 MiB) for journal truncation and post-response checkpoints. */
const WAL_SIZE_LIMIT = 4 * 1024 * 1024;

/** A node:sqlite connection running on its own worker thread. */
export class ThreadConnection {
	private readonly worker: Worker;
	private readonly waiting = new Map<number, Waiter>();
	private nextId = 1;
	private _inTransaction?: boolean;
	private _lastFreed = false;
	private _lastHasWaiters?: boolean;
	private _holderError?: Error;
	private ended?: Error;
	private closing?: Promise<undefined>;

	/** Whether SQLite had an open transaction after the thread's last answer; undefined for older connection threads. */
	get inTransaction(): boolean | undefined {
		return this._inTransaction;
	}

	/** Consumes any connection-thread holder-record write failure reported since the last check. */
	takeHolderError(): Error | undefined {
		const error = this._holderError;
		this._holderError = undefined;
		return error;
	}

	/**
	 * Consumes the release metadata reported by the connection thread when the transaction ended: whether the thread
	 * already wrote the `"free"` holder record, and whether the writers'-queue directory existed.
	 */
	takeReleaseState(): { readonly freed: boolean; readonly hasWaiters: boolean | undefined } {
		const state = { freed: this._lastFreed, hasWaiters: this._lastHasWaiters };
		this._lastFreed = false;
		this._lastHasWaiters = undefined;
		return state;
	}

	private constructor() {
		// None of the process's own flags: the caller's preloads would run again for every connection, and its
		// `--input-type=module` would make this source a module. Whether node:sqlite is available was settled by the
		// open before it started the thread.
		this.worker = new Worker(CONNECTION_SOURCE, {
			eval: true,
			execArgv: [],
			workerData: {
				nowSql: `SELECT ${sqliteDialect.nowMs} AS now`,
				statementCacheSize: STATEMENT_CACHE_SIZE,
				walAutoCheckpoint: WAL_AUTO_CHECKPOINT,
				walSizeLimit: WAL_SIZE_LIMIT,
			},
		});
		this.worker.on("message", (reply: ConnectionReply) => this.receive(reply));
		this.worker.on("error", (error: Error) => this.end(error));
		this.worker.on("exit", (code: number) =>
			this.end(new ConnectionThreadEndedError(`SQLite connection thread exited with code ${code}`)),
		);
	}

	/**
	 * Opens `openAs` (or `path`) on a thread of its own and resolves with the location SQLite reports for it. A failure
	 * to start the thread or to open the database rejects with its cause; the thread is gone then.
	 */
	static async open(
		path: string,
		options: {
			readonly readOnly: boolean;
			readonly openAs?: string;
			readonly busyTimeoutMs?: number;
			readonly heldDir?: HeldDirectoryIdentity;
		},
	): Promise<{ readonly connection: ThreadConnection; readonly location: string | null }> {
		const started = spare;
		spare = undefined;
		if (started !== undefined && started.ended === undefined) {
			try {
				return await ThreadConnection.openOn(started, path, options);
			} catch (error) {
				// The spare thread was lost before it answered: open on a thread of its own, as without one.
				if (error !== started.ended) throw error;
			}
		}
		return ThreadConnection.openOn(new ThreadConnection(), path, options);
	}

	/**
	 * Acquires the pre-started spare thread when available, or creates a fresh connection thread, so held-directory
	 * lock acquisition and database preparation run on the same worker thread that opens SQLite.
	 */
	static acquire(): ThreadConnection {
		const started = spare;
		spare = undefined;
		if (started !== undefined && started.ended === undefined) return started;
		return new ThreadConnection();
	}

	/** Opens SQLite on an already-taken connection thread (releasing its worker open lock on failure). */
	static async openExisting(
		connection: ThreadConnection,
		path: string,
		options: {
			readonly readOnly: boolean;
			readonly openAs?: string;
			readonly busyTimeoutMs?: number;
			readonly heldDir?: HeldDirectoryIdentity;
		},
	): Promise<{ readonly connection: ThreadConnection; readonly location: string | null }> {
		const location = await connection.request({
			kind: "open",
			path: options.openAs ?? path,
			readOnly: options.readOnly,
			...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
			...(options.heldDir === undefined ? {} : { heldDir: options.heldDir }),
		});
		return { connection, location: typeof location === "string" ? location : null };
	}

	/**
	 * Starts one connection thread now, for the next open to take, so that the thread's startup overlaps whatever the
	 * process does until then (an interactive session loads its modules meanwhile). Idle, the thread keeps nothing
	 * alive. Nothing starts when the process runs a preload or a module loader, which every worker thread runs again,
	 * or runs under the permission model; a thread that cannot start leaves every open as it is without one.
	 */
	static startSpare(): void {
		if (spare !== undefined || process.permission !== undefined) return;
		if (startupNodeOptions().some((option) => WORKER_CODE_OPTIONS.has(option.name))) return;
		try {
			const started = new ThreadConnection();
			started.worker.unref();
			spare = started;
		} catch {
			// Opens start their own threads.
		}
	}

	/** Ends the spare thread if no open has taken it. */
	static releaseSpare(): void {
		const started = spare;
		spare = undefined;
		if (started !== undefined) void started.stop();
	}

	private static async openOn(
		connection: ThreadConnection,
		path: string,
		options: {
			readonly readOnly: boolean;
			readonly openAs?: string;
			readonly busyTimeoutMs?: number;
			readonly heldDir?: HeldDirectoryIdentity;
		},
	): Promise<{ readonly connection: ThreadConnection; readonly location: string | null }> {
		try {
			const location = await connection.request({
				kind: "open",
				path: options.openAs ?? path,
				readOnly: options.readOnly,
				...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
				...(options.heldDir === undefined ? {} : { heldDir: options.heldDir }),
			});
			return { connection, location: typeof location === "string" ? location : null };
		} catch (error) {
			await connection.stop();
			throw error;
		}
	}

	/**
	 * Sends one request; resolves with the thread's answer or rejects with the driver's error, rebuilt. While a request
	 * waits for its answer the thread keeps the process alive; an idle connection does not, as a connection on the
	 * calling thread would not.
	 */
	request(request: ConnectionRequest): Promise<ConnectionAnswer> {
		if (request.kind === "close") return this.close();
		const answer = this.send(request);
		if (request.kind === "get")
			return answer.then((value) => (value === undefined ? undefined : rowsOf(value as RowTable)[0]));
		if (request.kind === "all") return answer.then((value) => rowsOf(value as RowTable));
		if (request.kind === "read") return answer.then((value) => (value as readonly RowTable[]).map(rowsOf));
		if (request.kind === "heldFs" && request.op === "openHolder")
			return answer.then((value): HeldOpenHolderAnswer => {
				const { removalFailures } = value as HeldOpenHolderWire;
				return { removalFailures: removalFailures.map(connectionError) };
			});
		if (request.kind === "lead" || (request.kind === "begin" && request.statements !== undefined))
			return answer.then((value): LeadAnswer | BeginContendedAnswer | undefined => {
				if (value === undefined) return undefined;
				if (typeof value === "object" && value !== null && "contended" in value)
					return value as BeginContendedAnswer;
				const { answers, failure, open } = value as LeadTable;
				return {
					answers: answers.map((each) => ({ rows: rowsOf(each), changes: each.changes })),
					...(failure === undefined ? {} : { failure: connectionError(failure), open: open === true }),
				};
			});
		return answer as Promise<ConnectionAnswer>;
	}

	private send(request: ConnectionRequest): Promise<ConnectionValue> {
		return new Promise<ConnectionValue>((resolve, reject) => {
			if (this.ended !== undefined) {
				reject(this.ended);
				return;
			}
			const id = this.nextId++;
			try {
				this.worker.postMessage({ id, ...request });
			} catch (error) {
				// A value the thread cannot receive.
				reject(error);
				return;
			}
			this.waiting.set(id, { resolve, reject });
			if (this.waiting.size === 1) this.worker.ref();
		});
	}

	/**
	 * Closes the database on its thread, then ends the thread: a `close` request. Requests sent after it are rejected. A
	 * thread already lost has nothing to close.
	 */
	private close(): Promise<undefined> {
		this.closing ??= (async () => {
			try {
				if (this.ended === undefined) await this.send({ kind: "close" });
			} finally {
				await this.stop();
			}
			return undefined;
		})();
		return this.closing;
	}

	private receive(reply: ConnectionReply): void {
		if (typeof reply.tx === "boolean") this._inTransaction = reply.tx;
		if (reply.freed === true) {
			this._lastFreed = true;
			this._lastHasWaiters = reply.hasWaiters;
		}
		if (reply.holderError !== undefined) this._holderError ??= connectionError(reply.holderError);
		const waiter = this.waiting.get(reply.id);
		if (waiter === undefined) return;
		this.waiting.delete(reply.id);
		if (this.waiting.size === 0) this.worker.unref();
		if (reply.failure === undefined) waiter.resolve(reply.value);
		else waiter.reject(connectionError(reply.failure));
	}

	/** Rejects every request still waiting, oldest first, and every later one. Ending again does nothing. */
	private end(cause: Error): void {
		if (this.ended !== undefined) return;
		// Kept for as long as the connection is: an error's stack, until formatted, keeps the functions of the frames it
		// names, and so whatever they hold, such as a session that closed its store.
		void cause.stack;
		this.ended = cause;
		const waiting = [...this.waiting.values()];
		this.waiting.clear();
		this.worker.unref();
		for (const waiter of waiting) waiter.reject(cause);
	}

	private async stop(): Promise<void> {
		this.end(new ConnectionThreadEndedError("SQLite connection closed"));
		await this.worker.terminate();
	}

	/** Calls `listener` once the connection's thread has exited, whether closed or lost. */
	onExit(listener: () => void): void {
		this.worker.once("exit", listener);
	}

	/**
	 * Starts a spare worker for a non-interactive or storage-overridden CLI
	 * invocation only when the real CLI/storage resolvers select a SQLite store.
	 */
	static async startSpareIfSqlNeeded(
		args: readonly string[],
		terminal: { readonly stdinIsTTY: boolean; readonly stdoutIsTTY: boolean },
		stillBeforeMain: () => boolean,
	): Promise<void> {
		const { shouldStartSpareDatabaseThread } = await import("../../utils/startup-database-spare.ts");
		if (stillBeforeMain() && shouldStartSpareDatabaseThread(args, false, terminal)) {
			ThreadConnection.startSpare();
		}
	}
}
