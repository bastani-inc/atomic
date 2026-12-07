import assert from "node:assert/strict";
import type { ExecFileOptions } from "node:child_process";
import type { BigIntStats, Stats } from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";
import type {
	ReadWindowsDirectorySecurityOptions,
	WindowsDirectorySecurity,
} from "../../packages/coding-agent/src/core/tools/windows-directory-security.ts";

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;
type ExecFileHook = (
	file: string,
	args: readonly string[],
	options: ExecFileOptions | undefined,
	callback: ExecFileCallback,
) => void;

const hooks = vi.hoisted(() => ({
	execFile: undefined as ExecFileHook | undefined,
	fileSystemOf: undefined as ((path: string) => Promise<{ name: string; local: boolean }>) | "missing" | undefined,
	readSecurity: undefined as
		| ((path: string, options?: ReadWindowsDirectorySecurityOptions) => Promise<WindowsDirectorySecurity | undefined>)
		| undefined,
	lstatOverride: new Map<string, (real: Stats | BigIntStats, options?: { bigint?: boolean }) => Stats | BigIntStats>(),
	lstatDirect: new Map<string, Stats | Error>(),
	realpathOverride: new Map<string, string | Error>(),
	userInfo: undefined as (() => { username: string }) | undefined,
	win32Paths: false,
}));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		execFile: ((
			file: string,
			args?: readonly string[] | ExecFileOptions | ExecFileCallback,
			options?: ExecFileOptions | ExecFileCallback,
			callback?: ExecFileCallback,
		) => {
			if (hooks.execFile === undefined) {
				return (actual.execFile as (...rest: unknown[]) => unknown)(file, args, options, callback);
			}
			const argList = Array.isArray(args) ? args : [];
			const opts = typeof options === "function" ? undefined : (options as ExecFileOptions | undefined);
			const cb = typeof args === "function" ? args : typeof options === "function" ? options : callback!;
			hooks.execFile(file, argList, opts, cb);
			return undefined;
		}) as typeof actual.execFile,
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: (async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
			const key = String(path);
			const direct = hooks.lstatDirect.get(key);
			if (direct !== undefined) {
				if (direct instanceof Error) throw direct;
				return direct;
			}
			const override = hooks.lstatOverride.get(key);
			if (override !== undefined) {
				const real = await actual.lstat(path, options as Parameters<typeof actual.lstat>[1]);
				return override(real, options as { bigint?: boolean } | undefined);
			}
			return actual.lstat(path, options as Parameters<typeof actual.lstat>[1]);
		}) as typeof actual.lstat,
		realpath: (async (
			path: Parameters<typeof actual.realpath>[0],
			options?: Parameters<typeof actual.realpath>[1],
		) => {
			const key = String(path);
			const override = hooks.realpathOverride.get(key);
			if (override !== undefined) {
				if (override instanceof Error) throw override;
				return override;
			}
			return actual.realpath(path, options);
		}) as typeof actual.realpath,
	};
});

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return {
		...actual,
		userInfo: ((...args: Parameters<typeof actual.userInfo>) => {
			if (hooks.userInfo !== undefined) {
				return { ...actual.userInfo(...args), ...hooks.userInfo() };
			}
			return actual.userInfo(...args);
		}) as typeof actual.userInfo,
	};
});

vi.mock("node:path", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:path")>();
	const isWinStyle = (p: string): boolean => p.startsWith("\\\\") || /^[A-Za-z]:[\\/]/u.test(p);
	return {
		...actual,
		resolve: (...paths: string[]) =>
			hooks.win32Paths && paths.length > 0 && isWinStyle(paths[0]!)
				? actual.win32.resolve(...paths)
				: actual.resolve(...paths),
		dirname: (p: string) => (hooks.win32Paths && isWinStyle(p) ? actual.win32.dirname(p) : actual.dirname(p)),
	};
});

vi.mock("../../packages/coding-agent/src/utils/module-require.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/utils/module-require.js")>();
	return {
		...actual,
		createModuleRequire: (url: string) => {
			const req = actual.createModuleRequire(url);
			return (id: string) => {
				if (id === "@bastani/atomic-natives" && hooks.fileSystemOf !== undefined) {
					return hooks.fileSystemOf === "missing" ? {} : { fileSystemOf: hooks.fileSystemOf };
				}
				return req(id);
			};
		},
	};
});

vi.mock("../../packages/coding-agent/src/core/tools/windows-directory-security.ts", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/tools/windows-directory-security.ts")>();
	return {
		...actual,
		readWindowsDirectorySecurityAsync: (path: string, options?: ReadWindowsDirectorySecurityOptions) =>
			hooks.readSecurity !== undefined
				? hooks.readSecurity(path, options)
				: actual.readWindowsDirectorySecurityAsync(path, options),
	};
});

const { assertPrivateStateFolder, ensurePrivateStateFolder, macosAclGrant, windowsAccountLabel } = await import(
	"../../packages/coding-agent/src/core/snapshots/private-state.ts"
);

const ME = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const OTHER_USER = "S-1-5-21-9999999999-8888888888-7777777777-1002";
const SYSTEM = "S-1-5-18";
const ADMINS = "S-1-5-32-544";
const CREATOR_OWNER = "S-1-3-0";
const OWNER_RIGHTS = "S-1-3-4";
const USERS = "S-1-5-32-545";
const AUTH_USERS = "S-1-5-11";
const EVERYONE = "S-1-1-0";
const NETWORK_SERVICE = "S-1-5-20";

const roots: string[] = [];

afterEach(() => {
	hooks.execFile = undefined;
	hooks.fileSystemOf = undefined;
	hooks.readSecurity = undefined;
	hooks.lstatOverride.clear();
	hooks.lstatDirect.clear();
	hooks.realpathOverride.clear();
	hooks.userInfo = undefined;
	hooks.win32Paths = false;
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "snap-plat-")));
	roots.push(dir);
	return dir;
}

async function withPlatform<T>(platform: NodeJS.Platform, work: () => Promise<T>): Promise<T> {
	const original = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { ...original, value: platform });
	try {
		return await work();
	} finally {
		Object.defineProperty(process, "platform", original);
	}
}

async function refusalOf(work: Promise<unknown>): Promise<SnapshotError> {
	const caught = await work.then(
		() => undefined,
		(error: unknown) => error,
	);
	assert.ok(caught instanceof SnapshotError, String(caught));
	assert.equal(caught.code, "state-folder-not-private", caught.message);
	assert.equal(caught.retryable, false);
	return caught;
}

function windowsSecurity(
	ownerSid: string,
	dacl: string,
	sids: readonly string[],
	currentSid = ME,
): WindowsDirectorySecurity {
	const types = [...dacl.matchAll(/\(([AD]);/gu)].map((match) => match[1]);
	return {
		currentSid,
		ownerSid,
		dacl,
		accessRules: sids.map((sid, index) => ({ allow: types[index] === "A", sid })),
	};
}

const PRIVATE_WIN_SECURITY = windowsSecurity(ME, `D:PAI(A;OICI;FA;;;${ME})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, [
	ME,
	SYSTEM,
	ADMINS,
]);

describe.skipIf(process.platform === "win32")("macOS state-folder ACL and file-system checks", () => {
	function installFakeLs(outputs: (folder: string) => string | Error): { calls: string[] } {
		const calls: string[] = [];
		hooks.execFile = (file, args, options, callback) => {
			if (file !== "/bin/ls") {
				callback(new Error(`unexpected binary: ${file}`), "", "");
				return;
			}
			if (args.length !== 3 || args[0] !== "-led" || args[1] !== "--") {
				callback(new Error(`unexpected ls args: ${JSON.stringify(args)}`), "", "");
				return;
			}
			if (options?.env?.LC_ALL !== "C" || options?.encoding !== "utf8") {
				callback(new Error(`unexpected ls options: ${JSON.stringify(options)}`), "", "");
				return;
			}
			const folder = args[2]!;
			calls.push(folder);
			const result = outputs(folder);
			if (result instanceof Error) {
				callback(result, "", result.message);
				return;
			}
			const limit = options?.maxBuffer ?? 1024 * 1024;
			if (Buffer.byteLength(result, "utf8") > limit) {
				callback(new Error("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"), "", "");
				return;
			}
			callback(null, result, "");
		};
		return { calls };
	}

	function cleanLs(folder: string, entries: readonly string[] = [], trailingNewline = true): string {
		const header = `drwx------${entries.length > 0 ? "+" : ""} 2 alice staff 64 Jan  1 00:00 ${folder}`;
		return `${[header, ...entries].join("\n")}${trailingNewline ? "\n" : ""}`;
	}

	function setBigintCtime(folder: string, readCtime: () => bigint): void {
		hooks.lstatOverride.set(folder, (real, options) => {
			if (!options?.bigint) return real;
			const ns = readCtime();
			return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
				birthtimeNs: 10n,
				ctimeNs: ns,
			});
		});
	}

	test("local APFS/HFS folders are accepted while non-local, unsupported, and unreadable file systems are refused", async () => {
		const base = tempRoot();
		const stateDir = join(base, "-state");
		mkdirSync(stateDir, { mode: 0o700 });
		hooks.userInfo = () => ({ username: "alice" });
		installFakeLs((folder) => cleanLs(folder));

		await withPlatform("darwin", async () => {
			hooks.fileSystemOf = async () => ({ name: "apfs", local: true });
			assert.equal(await assertPrivateStateFolder(stateDir), true);

			hooks.fileSystemOf = async () => ({ name: "hfs", local: true });
			assert.equal(await assertPrivateStateFolder(stateDir), true);

			hooks.fileSystemOf = async (p) =>
				p === stateDir ? { name: "msdos", local: true } : { name: "apfs", local: true };
			const fatErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.match(
				fatErr.message,
				/because it is on a file system that doesn't keep the permissions Atomic checks \(msdos\)/u,
			);

			hooks.fileSystemOf = async (p) =>
				p === stateDir ? { name: "NTFS", local: true } : { name: "apfs", local: true };
			const ntfsErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.match(ntfsErr.message, /permissions Atomic checks \(NTFS\)/u);

			hooks.fileSystemOf = async (p) =>
				p === stateDir ? { name: "smbfs", local: false } : { name: "apfs", local: true };
			const netErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.match(netErr.message, /because it is on a file system that isn't a local disk \(smbfs\)/u);

			hooks.fileSystemOf = "missing";
			const missingErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.match(
				missingErr.message,
				/because it can't be checked \(Error: this build of Atomic can't read file systems; reinstall Atomic\)/u,
			);
		});

		await withPlatform("freebsd", async () => {
			hooks.fileSystemOf = async () => {
				throw new Error("should not call fileSystemOf on freebsd");
			};
			assert.equal(await assertPrivateStateFolder(stateDir), true);
		});
	});

	test("macOS ACL entries filter safe grants, refuse unsafe or unreadable ones, and name the exact chmod command", async () => {
		const base = tempRoot();
		hooks.fileSystemOf = async () => ({ name: "apfs", local: true });
		hooks.userInfo = () => ({ username: "alice" });

		await withPlatform("darwin", async () => {
			const safeDir = join(base, "safe");
			mkdirSync(safeDir, { mode: 0o700 });
			installFakeLs((folder) =>
				folder === safeDir
					? cleanLs(folder, [
							" 0: group:everyone deny add_file",
							" 1: user:root allow add_file,delete",
							" 2: user:alice allow add_file,chown",
							" 3: group:staff allow read,list,search,execute",
						])
					: cleanLs(folder),
			);
			assert.equal(await assertPrivateStateFolder(safeDir), true);

			const unsafeDir = join(base, "unsafe");
			mkdirSync(unsafeDir, { mode: 0o700 });
			installFakeLs((folder) =>
				folder === unsafeDir
					? cleanLs(folder, [" 0: group:everyone deny delete", " 1: group:staff allow read,add_file,delete,list"])
					: cleanLs(folder),
			);
			const unsafeErr = await refusalOf(assertPrivateStateFolder(unsafeDir));
			assert.ok(
				unsafeErr.message.includes("because its access control list gives group:staff add_file,delete (entry 1)"),
				unsafeErr.message,
			);
			assert.ok(unsafeErr.message.includes(`Fix it with: chmod -a# 1 '${unsafeDir}'`), unsafeErr.message);

			const noTrailingNl = join(base, "no-nl");
			mkdirSync(noTrailingNl, { mode: 0o700 });
			installFakeLs((folder) =>
				folder === noTrailingNl ? cleanLs(folder, [" 0: group:everyone allow add_file"], false) : cleanLs(folder),
			);
			const noNlErr = await refusalOf(assertPrivateStateFolder(noTrailingNl));
			assert.ok(noNlErr.message.includes("gives group:everyone add_file (entry 0)"), noNlErr.message);

			const onlyInheritSelf = join(base, "only-inherit-self");
			mkdirSync(onlyInheritSelf, { mode: 0o700 });
			installFakeLs((folder) =>
				folder === onlyInheritSelf
					? cleanLs(folder, [" 0: group:everyone allow add_file,only_inherit"])
					: cleanLs(folder),
			);
			const inheritErr = await refusalOf(assertPrivateStateFolder(onlyInheritSelf));
			assert.ok(inheritErr.message.includes("gives group:everyone add_file (entry 0)"), inheritErr.message);

			for (const [label, output] of [
				["bad-header", "total 0\n"],
				["malformed-line", `${cleanLs(join(base, "x"), [], false)}\n not-an-acl-entry\n`],
				["skipped-index", cleanLs(join(base, "x"), [" 1: group:everyone allow read"])],
				["unknown-kind", cleanLs(join(base, "x"), [" 0: group:everyone unknown add_file"])],
			] as const) {
				const badDir = join(base, label);
				mkdirSync(badDir, { mode: 0o700 });
				installFakeLs((folder) => (folder === badDir ? output : cleanLs(folder)));
				const err = await refusalOf(assertPrivateStateFolder(badDir));
				assert.ok(err.message.includes("its access control list could not be read"), `${label}: ${err.message}`);
				assert.ok(err.message.includes(`Fix it with: chmod -N '${badDir}'`), `${label}: ${err.message}`);
			}

			const userInfoFailDir = join(base, "userinfo-fail");
			mkdirSync(userInfoFailDir, { mode: 0o700 });
			hooks.userInfo = () => {
				throw new Error("no passwd entry");
			};
			installFakeLs((folder) =>
				folder === userInfoFailDir ? cleanLs(folder, [" 0: user:undefined allow add_file"]) : cleanLs(folder),
			);
			const uErr = await refusalOf(assertPrivateStateFolder(userInfoFailDir));
			assert.ok(uErr.message.includes("gives user:undefined add_file (entry 0)"), uErr.message);

			const lsFailDir = join(base, "ls-fail");
			mkdirSync(lsFailDir, { mode: 0o700 });
			installFakeLs((folder) => (folder === lsFailDir ? new Error("EIO") : cleanLs(folder)));
			await assert.rejects(assertPrivateStateFolder(lsFailDir), /EIO/u);
		});
	});

	test("macOS safe-ACL cache reuses unchanged passes, invalidates on ctime changes, separates above vs itself, and skips caching across a concurrent change", async () => {
		const base = tempRoot();
		hooks.userInfo = () => ({ username: "alice" });

		const cachedDir = join(base, "cached");
		mkdirSync(cachedDir, { mode: 0o700 });
		let ctime = 100n;
		setBigintCtime(cachedDir, () => ctime);
		let unsafe = false;
		const { calls } = installFakeLs((folder) =>
			unsafe ? cleanLs(folder, [" 0: group:everyone allow add_file"]) : cleanLs(folder),
		);

		assert.equal(await macosAclGrant(cachedDir, true), undefined);
		assert.equal(calls.length, 1);
		assert.equal(await macosAclGrant(cachedDir, true), undefined);
		assert.equal(calls.length, 1);

		ctime = 200n;
		unsafe = true;
		assert.deepEqual(await macosAclGrant(cachedDir, true), {
			text: "gives group:everyone add_file (entry 0)",
			index: 0,
		});
		assert.equal(calls.length, 2);

		const splitKeyDir = join(base, "split-key");
		mkdirSync(splitKeyDir, { mode: 0o700 });
		setBigintCtime(splitKeyDir, () => 300n);
		installFakeLs((folder) => cleanLs(folder, [" 0: group:everyone allow add_file,only_inherit"]));
		assert.equal(await macosAclGrant(splitKeyDir, false), undefined);
		assert.deepEqual(await macosAclGrant(splitKeyDir, true), {
			text: "gives group:everyone add_file (entry 0)",
			index: 0,
		});

		const raceDir = join(base, "race");
		mkdirSync(raceDir, { mode: 0o700 });
		let raceCtime = 500n;
		setBigintCtime(raceDir, () => raceCtime);
		let lsCount = 0;
		installFakeLs((folder) => {
			lsCount += 1;
			if (lsCount === 1) {
				raceCtime = 600n;
				return cleanLs(folder);
			}
			return cleanLs(folder, [" 0: group:staff allow delete"]);
		});
		assert.equal(await macosAclGrant(raceDir, true), undefined);
		raceCtime = 500n;
		assert.deepEqual(await macosAclGrant(raceDir, true), {
			text: "gives group:staff delete (entry 0)",
			index: 0,
		});
	});

	test("macOS ancestor ACL checks skip only_inherit, add sudo only for root-owned folders when non-root, and suggest chmod -N when unreadable", async () => {
		const base = tempRoot();
		hooks.fileSystemOf = async () => ({ name: "apfs", local: true });
		hooks.userInfo = () => ({ username: "alice" });

		await withPlatform("darwin", async () => {
			const parentInherit = join(base, "parent-inherit");
			const stateInherit = join(parentInherit, "state");
			mkdirSync(stateInherit, { recursive: true, mode: 0o700 });
			installFakeLs((folder) =>
				folder === parentInherit
					? cleanLs(folder, [" 0: group:everyone allow add_file,only_inherit"])
					: cleanLs(folder),
			);
			assert.equal(await assertPrivateStateFolder(stateInherit), true);

			const ownParent = join(base, "own-parent");
			const ownState = join(ownParent, "state");
			mkdirSync(ownState, { recursive: true, mode: 0o700 });
			installFakeLs((folder) =>
				folder === ownParent ? cleanLs(folder, [" 0: group:staff allow delete_child"]) : cleanLs(folder),
			);
			const ownErr = await refusalOf(assertPrivateStateFolder(ownState));
			assert.ok(
				ownErr.message.includes(
					`the access control list of the folder "${ownParent}" above it gives group:staff delete_child (entry 0)`,
				),
				ownErr.message,
			);
			assert.ok(
				ownErr.message.includes(
					`Fix it with: chmod -a# 0 '${ownParent}', or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
				),
				ownErr.message,
			);

			const rootParent = join(base, "root-parent");
			const rootState = join(rootParent, "state");
			mkdirSync(rootState, { recursive: true, mode: 0o700 });
			hooks.lstatOverride.set(rootParent, (real) =>
				Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: 0 }),
			);
			installFakeLs((folder) =>
				folder === rootParent ? cleanLs(folder, [" 0: group:staff allow delete_child"]) : cleanLs(folder),
			);
			const rootErr = await refusalOf(assertPrivateStateFolder(rootState));
			assert.ok(
				rootErr.message.includes(`Fix it with: sudo chmod -a# 0 '${rootParent}', or choose`),
				rootErr.message,
			);

			const rootBadParent = join(base, "root-bad");
			const rootBadState = join(rootBadParent, "state");
			mkdirSync(rootBadState, { recursive: true, mode: 0o700 });
			hooks.lstatOverride.set(rootBadParent, (real) =>
				Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: 0 }),
			);
			installFakeLs((folder) =>
				folder === rootBadParent ? cleanLs(folder, [" 0: group:staff unknown delete"]) : cleanLs(folder),
			);
			const rootBadErr = await refusalOf(assertPrivateStateFolder(rootBadState));
			assert.ok(
				rootBadErr.message.includes(`Fix it with: sudo chmod -N '${rootBadParent}', or choose`),
				rootBadErr.message,
			);

			const getuidSpy = vi.spyOn(process, "getuid").mockReturnValue(0);
			try {
				const asRootParent = join(base, "as-root-parent");
				const asRootState = join(asRootParent, "state");
				mkdirSync(asRootState, { recursive: true, mode: 0o700 });
				hooks.lstatOverride.set(asRootParent, (real) =>
					Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: 0 }),
				);
				hooks.lstatOverride.set(asRootState, (real) =>
					Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: 0 }),
				);
				installFakeLs((folder) =>
					folder === asRootParent ? cleanLs(folder, [" 0: group:staff allow delete_child"]) : cleanLs(folder),
				);
				const asRootErr = await refusalOf(assertPrivateStateFolder(asRootState));
				assert.ok(
					asRootErr.message.includes(`Fix it with: chmod -a# 0 '${asRootParent}', or choose`),
					asRootErr.message,
				);
			} finally {
				getuidSpy.mockRestore();
			}
		});
	});
});

describe("Windows state-folder security, fix advice, filesystem, and restriction checks", () => {
	test("windowsAccountLabel translates valid SIDs via Windows PowerShell with credentials stripped and rejects malformed SIDs", async () => {
		vi.stubEnv("SystemRoot", "C:\\Windows");
		vi.stubEnv("ATOMIC_SNAPSHOTS_ENCRYPTION_KEY", "super-secret");
		const psCalls: Array<{ file: string; args: readonly string[]; options: ExecFileOptions | undefined }> = [];
		let response: string | Error = "  CONTOSO\\alice \r\n";
		hooks.execFile = (file, args, options, callback) => {
			psCalls.push({ file, args, options });
			if (response instanceof Error) callback(response, "", response.message);
			else callback(null, response, "");
		};

		await withPlatform("win32", async () => {
			assert.equal(await windowsAccountLabel(OTHER_USER), `CONTOSO\\alice, ${OTHER_USER}`);
			assert.equal(psCalls.length, 1);
			assert.equal(psCalls[0]!.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
			assert.deepEqual(psCalls[0]!.args, [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`(New-Object System.Security.Principal.SecurityIdentifier('${OTHER_USER}')).Translate([System.Security.Principal.NTAccount]).Value`,
			]);
			assert.equal(psCalls[0]!.options?.windowsHide, true);
			assert.equal(psCalls[0]!.options?.encoding, "utf8");
			assert.equal(psCalls[0]!.options?.timeout, 15_000);
			assert.equal(psCalls[0]!.options?.env?.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY, undefined);

			response = "   \r\n";
			assert.equal(await windowsAccountLabel(OTHER_USER), OTHER_USER);

			response = new Error("lookup failed");
			assert.equal(await windowsAccountLabel(OTHER_USER), OTHER_USER);

			const beforeBad = psCalls.length;
			for (const bad of [`';whoami;'${OTHER_USER}`, `${OTHER_USER}';whoami;'`, "S-1-5-abc", "S-1", "not-a-sid"]) {
				assert.equal(await windowsAccountLabel(bad), bad);
			}
			assert.equal(psCalls.length, beforeBad);

			vi.stubEnv("SystemRoot", "");
			assert.equal(await windowsAccountLabel(OTHER_USER), OTHER_USER);
			assert.equal(psCalls.length, beforeBad);
		});

		vi.stubEnv("SystemRoot", "C:\\Windows");
		await withPlatform("linux", async () => {
			const beforeLinux = psCalls.length;
			assert.equal(await windowsAccountLabel(OTHER_USER), OTHER_USER);
			assert.equal(psCalls.length, beforeLinux);
		});
	});

	test("Windows network shares, device paths, and file system types are classified accurately", async () => {
		const base = tempRoot();
		const stateDir = join(base, "state");
		mkdirSync(stateDir, { mode: 0o700 });
		hooks.win32Paths = true;
		hooks.readSecurity = async () => PRIVATE_WIN_SECURITY;

		await withPlatform("win32", async () => {
			for (const share of [
				"\\\\server\\share\\images",
				"\\\\?\\UNC\\server\\share\\images",
				"\\\\a\\c:\\images",
				"\\\\?\\1:\\images",
				"\\\\server\\share\\nested\\\\?\\c:\\images",
			]) {
				const err = await refusalOf(assertPrivateStateFolder(share));
				assert.ok(err.message.includes("because it is on a network share"), `${share}: ${err.message}`);
			}

			for (const localDevice of [
				"\\\\?\\C:\\nonexistent-atomic-test-dir-1",
				"\\\\.\\D:\\nonexistent-atomic-test-dir-2",
			]) {
				hooks.lstatDirect.set(localDevice, Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
				assert.equal(await assertPrivateStateFolder(localDevice), false, localDevice);
			}
			hooks.lstatDirect.clear();

			hooks.fileSystemOf = async () => ({ name: "NTFS", local: true });
			assert.equal(await assertPrivateStateFolder(stateDir), true);

			hooks.fileSystemOf = async () => ({ name: "ReFS", local: true });
			assert.equal(await assertPrivateStateFolder(stateDir), true);

			hooks.fileSystemOf = async (p) =>
				p === stateDir ? { name: "FAT32", local: true } : { name: "NTFS", local: true };
			const fatErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.ok(
				fatErr.message.includes(
					"because it is on a file system that doesn't keep the permissions Atomic checks (FAT32)",
				),
				fatErr.message,
			);

			hooks.fileSystemOf = async (p) =>
				p === stateDir ? { name: "apfs", local: true } : { name: "NTFS", local: true };
			const apfsErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.ok(apfsErr.message.includes("permissions Atomic checks (apfs)"), apfsErr.message);

			hooks.fileSystemOf = async (p) =>
				p === stateDir ? { name: "", local: false } : { name: "NTFS", local: true };
			const unnamedNetErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.ok(
				unnamedNetErr.message.includes("because it is on a network drive, so another account"),
				unnamedNetErr.message,
			);

			hooks.fileSystemOf = async (p) =>
				p === stateDir ? { name: "SMB", local: false } : { name: "NTFS", local: true };
			const namedNetErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.ok(
				namedNetErr.message.includes("because it is on a network drive (SMB), so another account"),
				namedNetErr.message,
			);

			hooks.fileSystemOf = async (p) => {
				if (p === stateDir) throw Object.assign(new Error("disk read failed"), { code: "EIO" });
				return { name: "NTFS", local: true };
			};
			const errIo = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.ok(errIo.message.includes("because it can't be checked (EIO)"), errIo.message);

			hooks.fileSystemOf = "missing";
			const missingErr = await refusalOf(assertPrivateStateFolder(stateDir));
			assert.ok(
				missingErr.message.includes(
					"because it can't be checked (Error: this build of Atomic can't read file systems; reinstall Atomic)",
				),
				missingErr.message,
			);
		});
	});

	test("Windows state-folder refusals format exact PowerShell icacls fix commands for unreadable, untrusted-owner, and untrusted-grant cases", async () => {
		const base = tempRoot();
		const quotedDir = join(base, "bob's-state");
		mkdirSync(quotedDir, { mode: 0o700 });
		const quotedWord = `'${quotedDir.replace(/'/gu, "''")}'`;
		hooks.fileSystemOf = async () => ({ name: "NTFS", local: true });

		await withPlatform("win32", async () => {
			const seenFresh: Array<boolean | undefined> = [];
			hooks.readSecurity = async (p, options) => {
				if (p === quotedDir) {
					seenFresh.push(options?.fresh);
					return undefined;
				}
				return PRIVATE_WIN_SECURITY;
			};
			const unreadableErr = await refusalOf(assertPrivateStateFolder(quotedDir));
			assert.equal(seenFresh[0], true);
			assert.ok(
				unreadableErr.message.includes("because its ownership could not be verified"),
				unreadableErr.message,
			);
			assert.ok(
				unreadableErr.message.includes(
					`Make it private to you, SYSTEM and Administrators (for example with icacls ${quotedWord} /inheritance:r).`,
				),
				unreadableErr.message,
			);

			hooks.readSecurity = async (p) =>
				p === quotedDir ? windowsSecurity(ME, "D:(A;;ZZ;;;SY)", [SYSTEM]) : PRIVATE_WIN_SECURITY;
			const badAclErr = await refusalOf(assertPrivateStateFolder(quotedDir));
			assert.ok(
				badAclErr.message.includes("because its access control list could not be verified"),
				badAclErr.message,
			);

			hooks.readSecurity = async (p) =>
				p === quotedDir
					? windowsSecurity(
							OTHER_USER,
							`D:(A;OICI;FA;;;${ME})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;CO)(A;OICI;FA;;;OW)(D;;FA;;;WD)`,
							[ME, SYSTEM, ADMINS, CREATOR_OWNER, OWNER_RIGHTS, EVERYONE],
						)
					: PRIVATE_WIN_SECURITY;
			const ownerOnlyErr = await refusalOf(assertPrivateStateFolder(quotedDir));
			assert.ok(
				ownerOnlyErr.message.endsWith(
					`Fix it in PowerShell with: icacls ${quotedWord} /setowner '*${ME}'; icacls ${quotedWord} /grant:r '*${ME}:(OI)(CI)F' '*${SYSTEM}:(OI)(CI)F' '*${ADMINS}:(OI)(CI)F'; icacls ${quotedWord} /inheritance:r`,
				),
				ownerOnlyErr.message,
			);

			hooks.readSecurity = async (p) =>
				p === quotedDir
					? windowsSecurity(
							SYSTEM,
							`D:(A;OICI;FA;;;${ME})(A;OICI;FA;;;SY)(D;;FA;;;WD)(A;;0x1301bf;;;BU)(A;;0x1301bf;;;AU)(A;;0x1301bf;;;BU)`,
							[ME, SYSTEM, EVERYONE, USERS, AUTH_USERS, USERS],
						)
					: PRIVATE_WIN_SECURITY;
			const twoGrantsErr = await refusalOf(assertPrivateStateFolder(quotedDir));
			assert.ok(
				twoGrantsErr.message.endsWith(
					`Fix it in PowerShell with: icacls ${quotedWord} /grant:r '*${ME}:(OI)(CI)F' '*${SYSTEM}:(OI)(CI)F' '*${ADMINS}:(OI)(CI)F'; icacls ${quotedWord} /inheritance:r; icacls ${quotedWord} /remove:g '*${USERS}' '*${AUTH_USERS}'`,
				),
				twoGrantsErr.message,
			);

			hooks.readSecurity = async (p) =>
				p === quotedDir
					? windowsSecurity(ME, `D:(A;OICI;FA;;;${ME})(A;;0x1301bf;;;BU)`, [ME, USERS])
					: PRIVATE_WIN_SECURITY;
			const ownWithGrantErr = await refusalOf(assertPrivateStateFolder(quotedDir));
			assert.ok(!ownWithGrantErr.message.includes("/setowner"), ownWithGrantErr.message);
			assert.ok(ownWithGrantErr.message.includes(`/remove:g '*${USERS}'`), ownWithGrantErr.message);
		});
	});

	test("Windows ancestor checks refuse links, foreign file systems, unreadable/unverified descriptors, untrusted owners, and delete/delete-child/permissions grants", async () => {
		const base = tempRoot();
		hooks.fileSystemOf = async () => ({ name: "NTFS", local: true });
		hooks.readSecurity = async () => PRIVATE_WIN_SECURITY;

		await withPlatform("win32", async () => {
			const realTarget = join(base, "real-target");
			const linkAbove = join(base, "link-above");
			mkdirSync(join(realTarget, "sub", "state"), { recursive: true, mode: 0o700 });
			symlinkSync(realTarget, linkAbove, process.platform === "win32" ? "junction" : "dir");
			const linkState = join(linkAbove, "sub", "state");

			const linkErr = await refusalOf(assertPrivateStateFolder(linkState));
			assert.ok(
				linkErr.message.includes(
					`the folder "${linkAbove}" above it is a link, and Windows can't tell Atomic who may replace a link`,
				),
				linkErr.message,
			);
			assert.ok(
				linkErr.message.includes(
					`Set snapshots.imageDir to a path without links, such as one under "${realTarget}".`,
				),
				linkErr.message,
			);

			hooks.realpathOverride.set(linkAbove, Object.assign(new Error("gone"), { code: "ENOENT" }));
			const unresolvableLinkErr = await refusalOf(assertPrivateStateFolder(linkState));
			assert.ok(
				unresolvableLinkErr.message.endsWith("Set snapshots.imageDir to a path without links."),
				unresolvableLinkErr.message,
			);
			hooks.realpathOverride.clear();

			const parent = join(base, "parent");
			const state = join(parent, "state");
			mkdirSync(state, { recursive: true, mode: 0o700 });

			hooks.fileSystemOf = async (p) =>
				p === parent ? { name: "FAT32", local: true } : { name: "NTFS", local: true };
			const foreignAboveErr = await refusalOf(assertPrivateStateFolder(state));
			assert.ok(
				foreignAboveErr.message.includes(
					`the folder "${parent}" above it is on a file system that doesn't keep the permissions Atomic checks (FAT32)`,
				),
				foreignAboveErr.message,
			);
			hooks.fileSystemOf = async () => ({ name: "NTFS", local: true });

			const mappedParent = join(base, "mapped-drive");
			const mappedState = join(mappedParent, "state");
			mkdirSync(mappedState, { recursive: true, mode: 0o700 });
			hooks.win32Paths = true;
			hooks.realpathOverride.set(mappedParent, "\\\\fileserver\\share\\mapped");
			const fakeDirStat = await (await import("node:fs/promises")).lstat(mappedParent);
			hooks.lstatDirect.set("\\\\fileserver\\share\\mapped", fakeDirStat);
			hooks.lstatDirect.set("\\\\fileserver\\share\\", fakeDirStat);
			const mappedShareErr = await refusalOf(assertPrivateStateFolder(mappedState));
			assert.ok(
				mappedShareErr.message.includes(
					'the folder "\\\\fileserver\\share\\mapped" above it is on a network share',
				),
				mappedShareErr.message,
			);
			hooks.win32Paths = false;
			hooks.realpathOverride.clear();
			hooks.lstatDirect.clear();

			hooks.readSecurity = async (p) => (p === parent ? undefined : PRIVATE_WIN_SECURITY);
			const unreadableAboveErr = await refusalOf(assertPrivateStateFolder(state));
			assert.ok(
				unreadableAboveErr.message.includes(`Atomic couldn't read who can change the folder "${parent}" above it`),
				unreadableAboveErr.message,
			);

			hooks.readSecurity = async (p) =>
				p === parent ? windowsSecurity("O:unknown", "D:(A;;FA;;;SY)", [SYSTEM]) : PRIVATE_WIN_SECURITY;
			const unverifiedAboveErr = await refusalOf(assertPrivateStateFolder(state));
			assert.ok(
				unverifiedAboveErr.message.includes(
					`Atomic couldn't verify who can change the folder "${parent}" above it`,
				),
				unverifiedAboveErr.message,
			);

			hooks.readSecurity = async (p) =>
				p === parent ? windowsSecurity(NETWORK_SERVICE, "D:(A;OICI;FA;;;SY)", [SYSTEM]) : PRIVATE_WIN_SECURITY;
			const ownerAboveErr = await refusalOf(assertPrivateStateFolder(state));
			assert.ok(
				ownerAboveErr.message.includes(
					`the folder "${parent}" above it belongs to another account or group (NT AUTHORITY\\NETWORK SERVICE, ${NETWORK_SERVICE}), which could rename or replace what it holds`,
				),
				ownerAboveErr.message,
			);
			assert.ok(ownerAboveErr.message.includes(`icacls '${parent}' /setowner '*${ADMINS}'`), ownerAboveErr.message);

			hooks.readSecurity = async (p) =>
				p === parent
					? windowsSecurity(SYSTEM, "D:(A;OICI;FA;;;SY)(A;;SD;;;BU)", [SYSTEM, USERS])
					: PRIVATE_WIN_SECURITY;
			const deleteErr = await refusalOf(assertPrivateStateFolder(state));
			assert.ok(
				deleteErr.message.includes(
					`another account or group (BUILTIN\\Users, ${USERS}) can rename or delete the folder "${parent}" above it`,
				),
				deleteErr.message,
			);

			hooks.readSecurity = async (p) =>
				p === parent
					? windowsSecurity(SYSTEM, "D:(A;OICI;FA;;;SY)(A;;DT;;;BU)", [SYSTEM, USERS])
					: PRIVATE_WIN_SECURITY;
			const deleteChildErr = await refusalOf(assertPrivateStateFolder(state));
			assert.ok(
				deleteChildErr.message.includes(
					`another account or group (BUILTIN\\Users, ${USERS}) can rename or delete the folders in the folder "${parent}" above it`,
				),
				deleteChildErr.message,
			);

			hooks.readSecurity = async (p) =>
				p === parent
					? windowsSecurity(SYSTEM, "D:(A;OICI;FA;;;SY)(A;;WD;;;WD)", [SYSTEM, EVERYONE])
					: PRIVATE_WIN_SECURITY;
			const permsErr = await refusalOf(assertPrivateStateFolder(state));
			assert.ok(
				permsErr.message.includes(
					`another account or group (Everyone, ${EVERYONE}) can change the permissions of the folder "${parent}" above it`,
				),
				permsErr.message,
			);
			assert.ok(permsErr.message.includes(`/remove:g '*${EVERYONE}'`), permsErr.message);

			let fsRoot = base;
			while (dirname(fsRoot) !== fsRoot) fsRoot = dirname(fsRoot);
			hooks.readSecurity = async (p) =>
				p === fsRoot
					? windowsSecurity(ME, `D:(A;OICI;FA;;;SY)(A;ID;0x1301bf;;;AU)`, [SYSTEM, AUTH_USERS])
					: PRIVATE_WIN_SECURITY;
			assert.equal(await assertPrivateStateFolder(state), true);
		});
	});

	test("ensurePrivateStateFolder on Windows restricts newly created folders with icacls, removes remaining untrusted grants, and fails closed if SystemRoot or descriptors are missing", async () => {
		const base = tempRoot();
		vi.stubEnv("SystemRoot", "C:\\Windows");
		vi.stubEnv("ATOMIC_SNAPSHOTS_ENCRYPTION_KEY", "super-secret");
		hooks.fileSystemOf = async () => ({ name: "NTFS", local: true });

		const icaclsCalls: Array<{ file: string; args: readonly string[]; options: ExecFileOptions | undefined }> = [];
		hooks.execFile = (file, args, options, callback) => {
			icaclsCalls.push({ file, args, options });
			callback(null, "", "");
		};

		await withPlatform("win32", async () => {
			const withUntrusted = join(base, "with-untrusted");
			let readsForNew = 0;
			hooks.readSecurity = async (p) => {
				if (p !== withUntrusted) return PRIVATE_WIN_SECURITY;
				readsForNew += 1;
				if (readsForNew === 1) return PRIVATE_WIN_SECURITY;
				if (readsForNew === 2) {
					return windowsSecurity(
						ME,
						`D:(A;OICI;FA;;;${ME})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;CO)(A;OICI;FA;;;OW)(D;;FA;;;WD)(A;;0x1301bf;;;BU)(A;;0x1301bf;;;AU)(A;;0x1301bf;;;BU)`,
						[ME, SYSTEM, ADMINS, CREATOR_OWNER, OWNER_RIGHTS, EVERYONE, USERS, AUTH_USERS, USERS],
					);
				}
				return PRIVATE_WIN_SECURITY;
			};
			await ensurePrivateStateFolder(withUntrusted);
			assert.equal(icaclsCalls.length, 3);
			const expectedIcacls = join("C:\\Windows\\System32", "icacls.exe");
			for (const call of icaclsCalls) {
				assert.equal(call.file, expectedIcacls);
				assert.equal(call.options?.windowsHide, true);
				assert.equal(call.options?.env?.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY, undefined);
			}
			assert.deepEqual(icaclsCalls[0]!.args, [
				withUntrusted,
				"/grant:r",
				`*${ME}:(OI)(CI)F`,
				`*${SYSTEM}:(OI)(CI)F`,
				`*${ADMINS}:(OI)(CI)F`,
			]);
			assert.deepEqual(icaclsCalls[1]!.args, [withUntrusted, "/inheritance:r"]);
			assert.deepEqual(icaclsCalls[2]!.args, [withUntrusted, "/remove:g", `*${USERS}`, `*${AUTH_USERS}`]);

			icaclsCalls.length = 0;
			const cleanNew = join(base, "clean-new");
			let cleanReads = 0;
			hooks.readSecurity = async (p) => {
				if (p !== cleanNew) return PRIVATE_WIN_SECURITY;
				cleanReads += 1;
				if (cleanReads === 2) {
					return windowsSecurity(ME, `D:(A;OICI;FA;;;${ME})(A;OICI;FA;;;SY)(D;;FA;;;WD)`, [ME, SYSTEM, EVERYONE]);
				}
				return PRIVATE_WIN_SECURITY;
			};
			await ensurePrivateStateFolder(cleanNew);
			assert.equal(icaclsCalls.length, 2);

			icaclsCalls.length = 0;
			const afterMissing = join(base, "after-missing");
			let afterReads = 0;
			hooks.readSecurity = async (p) => {
				if (p !== afterMissing) return PRIVATE_WIN_SECURITY;
				afterReads += 1;
				return afterReads === 1 ? PRIVATE_WIN_SECURITY : undefined;
			};
			await refusalOf(ensurePrivateStateFolder(afterMissing));
			assert.equal(icaclsCalls.length, 2);

			icaclsCalls.length = 0;
			const initialMissing = join(base, "initial-missing");
			hooks.readSecurity = async (p) => (p === initialMissing ? undefined : PRIVATE_WIN_SECURITY);
			await refusalOf(ensurePrivateStateFolder(initialMissing));
			assert.equal(icaclsCalls.length, 0);

			icaclsCalls.length = 0;
			vi.stubEnv("SystemRoot", "");
			const noSystemRoot = join(base, "no-sysroot");
			hooks.readSecurity = async (p) =>
				p === noSystemRoot
					? windowsSecurity(ME, `D:(A;;FA;;;${ME})(A;;0x1301bf;;;BU)`, [ME, USERS])
					: PRIVATE_WIN_SECURITY;
			await refusalOf(ensurePrivateStateFolder(noSystemRoot));
			assert.equal(icaclsCalls.length, 0);
		});
	});
});
