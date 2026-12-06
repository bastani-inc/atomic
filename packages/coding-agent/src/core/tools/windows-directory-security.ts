/**
 * Windows owner-SID and DACL verification for the session temp tree.
 *
 * POSIX proves ownership of an existing temp component with a uid comparison
 * and a mode check. Node exposes neither on Windows — `lstatSync` reports
 * uid/gid 0 — so this module reads the real security descriptor and decides
 * from SIDs alone: the owner must
 * be a trusted principal and every access-allowed ACE must grant only trusted
 * principals. Names are never compared; two accounts can share a display name,
 * but never a SID.
 *
 * The native module reads the descriptor directly. When that binding is
 * unavailable or cannot read the directory, an asynchronous PowerShell
 * subprocess reads it instead. Reads start after the synchronous caller
 * returns, so a synchronous check never reads the descriptor. A successful
 * verification is cached for the life of the process, keyed to the
 * directory's path and identity (its file ID and creation time),
 * and a directory inside a verified one needs no read of its own (see
 * `verifyWindowsDirectorySecurityAsync`). A directory swapped underneath the
 * path is a new file with a new ID and is read again.
 * Failures are not cached: a refusal means "no spill file this time", and a
 * transient read failure must not disable persistence for the rest of the
 * process.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import type { Socket } from "node:net";
import { dirname, resolve } from "node:path";
import type { Readable } from "node:stream";
import { setLongTimeout } from "@bastani/atomic-timers";
import { helperLaunchAsync, missingHelperOptions } from "../../utils/helper-command.ts";
import { createModuleRequire } from "../../utils/module-require.js";
import { windowsPowerShellEnvironment } from "../../utils/windows-powershell.ts";
import { asyncScope } from "../async-scope.ts";

/** One DACL entry with its trustee resolved to a literal SID. */
export interface WindowsAccessRule {
	/** True for an access-allowed entry, false for access-denied. */
	allow: boolean;
	/** The SID the entry applies to. */
	sid: string;
}

/** What the security read produces: the caller's SID plus the descriptor. */
export interface WindowsDirectorySecurity {
	/** SID of the current process token's user. */
	currentSid: string;
	/** SID owning the directory. */
	ownerSid: string;
	/** The DACL portion of the descriptor in SDDL form (may be empty). */
	dacl: string;
	/**
	 * Every DACL entry with its trustee as a literal SID (`GetAccessRules`
	 * resolves domain-relative SDDL abbreviations such as `LA` that a
	 * name-side parse cannot). The SDDL string above cross-checks that these
	 * rules describe the whole DACL: only plain allow/deny ACE types, one
	 * rule per ACE.
	 */
	accessRules: readonly WindowsAccessRule[];
}

/**
 * Principals allowed to own, or hold access-allowed ACEs on, a temp component.
 *
 * SYSTEM and Administrators hold both on any per-user Windows temp directory
 * by inheritance, and both can reach any file on the volume regardless, so
 * permitting them grants nothing an attacker did not already have. Elevated
 * processes also create directories owned by the Administrators group rather
 * than the user, which is why the owner check shares this set. CREATOR OWNER
 * is inherit-only plumbing: it materializes as the creating account on
 * descendants, and creation inside the tree is already restricted to the
 * SIDs allowed here.
 */
const TRUSTED_STATIC_SIDS = new Set<string>([
	"S-1-5-18", // Local System
	"S-1-5-32-544", // Builtin Administrators
	"S-1-3-0", // Creator Owner
	"S-1-3-4", // Owner Rights
]);

/**
 * Decide whether a directory's descriptor is safe to adopt.
 *
 * Returns a refusal reason, or `undefined` when the directory is owned by a
 * trusted principal and its DACL grants access to trusted principals only.
 * Exported as a pure function so the decision table is testable on any host.
 */
export function evaluateWindowsDirectorySecurity(security: WindowsDirectorySecurity): string | undefined {
	const trusted = (sid: string): boolean => sid === security.currentSid || TRUSTED_STATIC_SIDS.has(sid);
	if (!security.ownerSid.startsWith("S-1-")) {
		return "its owner could not be verified";
	}
	if (!trusted(security.ownerSid)) {
		return "it is owned by another account";
	}
	const parsed = daclAces(security.dacl);
	if ("problem" in parsed) {
		return parsed.problem;
	}
	const { aces } = parsed;
	for (const ace of aces) {
		const type = ace.slice(1, -1).split(";")[0];
		if (type !== "A" && type !== "D") {
			// Conditional, object, and callback ACEs are not modeled by the
			// resolved access rules below, so a DACL containing one cannot be
			// proven restrictive.
			return "its access control list could not be verified";
		}
	}
	if (security.accessRules.length !== aces.length) {
		// The resolved rules must describe the whole DACL; a mismatch means
		// part of it was not translated and cannot be checked.
		return "its access control list could not be verified";
	}
	for (const rule of security.accessRules) {
		if (!rule.allow) {
			continue; // A deny entry only ever removes access.
		}
		if (!rule.sid.startsWith("S-1-")) {
			return "its access control list could not be verified";
		}
		if (!trusted(rule.sid)) {
			return "it grants access to another account";
		}
	}
	return undefined;
}

/** The ACE strings of an SDDL DACL, such as `(A;OICI;FA;;;SY)`, or why they could not be read. */
function daclAces(sddl: string): { aces: string[] } | { problem: string } {
	// `Get-Acl` renders a null DACL (everyone has full control) as an absent
	// `D:` section; an empty DACL (`D:` with no ACEs) grants nobody anything
	// and is fine.
	const dacl = sddl.trim();
	if (!dacl.startsWith("D:")) {
		return { problem: "it has no access control list" };
	}
	let rest = dacl.slice(2);
	const flagsEnd = rest.indexOf("(");
	const flags = flagsEnd === -1 ? rest : rest.slice(0, flagsEnd);
	if (!/^[A-Z]*$/.test(flags)) {
		return { problem: "its access control list could not be parsed" };
	}
	rest = flagsEnd === -1 ? "" : rest.slice(flagsEnd);
	const aces = rest.match(/\([^()]*\)/g) ?? [];
	if (aces.join("") !== rest) {
		return { problem: "its access control list could not be parsed" };
	}
	return { aces };
}

/** One DACL entry with the rights it grants and whether it applies to the directory itself. */
export interface WindowsAccessEntry {
	allow: boolean;
	sid: string;
	/** The access mask, such as 0x1301bf for Modify. */
	mask: number;
	/** True when the entry only passes to folders and files created inside later (SDDL flag `IO`). */
	inheritOnly: boolean;
}

/** SDDL right abbreviations (ConvertSecurityDescriptorToStringSecurityDescriptor writes a mask as these or as hex). */
const SDDL_RIGHTS: Readonly<Record<string, number>> = {
	GA: 0x10000000,
	GR: 0x80000000,
	GW: 0x40000000,
	GX: 0x20000000,
	RC: 0x20000,
	SD: 0x10000,
	WD: 0x40000,
	WO: 0x80000,
	CC: 0x1,
	DC: 0x2,
	LC: 0x4,
	SW: 0x8,
	RP: 0x10,
	WP: 0x20,
	DT: 0x40,
	LO: 0x80,
	CR: 0x100,
	FA: 0x1f01ff,
	FR: 0x120089,
	FW: 0x120116,
	FX: 0x1200a0,
	KA: 0xf003f,
	KR: 0x20019,
	KW: 0x20006,
	KX: 0x20019,
};

const SDDL_ACE_FLAGS = new Set(["OI", "CI", "NP", "IO", "ID", "SA", "FA"]);

/** SDDL abbreviations of well-known SIDs, to check that each ACE and its resolved rule describe the same account. */
const SDDL_SIDS: Readonly<Record<string, string>> = {
	WD: "S-1-1-0",
	CO: "S-1-3-0",
	OW: "S-1-3-4",
	NU: "S-1-5-2",
	IU: "S-1-5-4",
	AU: "S-1-5-11",
	SY: "S-1-5-18",
	LS: "S-1-5-19",
	NS: "S-1-5-20",
	BA: "S-1-5-32-544",
	BU: "S-1-5-32-545",
	BG: "S-1-5-32-546",
	PU: "S-1-5-32-547",
};

/** Two-letter tokens of `text`, or `undefined` when one is not in `known`. */
function sddlTokens(text: string, known: (token: string) => boolean): string[] | undefined {
	const tokens = text.match(/../g) ?? [];
	return tokens.join("") === text && tokens.every(known) ? tokens : undefined;
}

/**
 * Every DACL entry with its access mask, inheritance and resolved SID, or `undefined` when the DACL holds an entry
 * other than a plain allow or deny, or a part that cannot be read. The SDDL gives each entry's mask and flags and the
 * resolved rules give its SID, in the same order; where the SDDL names the SID too, the two must agree.
 */
export function windowsAccessEntries(security: WindowsDirectorySecurity): WindowsAccessEntry[] | undefined {
	const parsed = daclAces(security.dacl);
	if ("problem" in parsed || parsed.aces.length !== security.accessRules.length) {
		return undefined;
	}
	const entries: WindowsAccessEntry[] = [];
	for (const [index, ace] of parsed.aces.entries()) {
		const fields = ace.slice(1, -1).split(";");
		const [type, flags = "", rights = "", objectType, inheritedObjectType, sid = ""] = fields;
		const rule = security.accessRules[index]!;
		if (fields.length !== 6 || objectType || inheritedObjectType || rule.allow !== (type === "A")) {
			return undefined;
		}
		const namedSid = Object.hasOwn(SDDL_SIDS, sid) ? SDDL_SIDS[sid] : sid.startsWith("S-1-") ? sid : rule.sid;
		if ((type !== "A" && type !== "D") || namedSid !== rule.sid) {
			return undefined;
		}
		const flagTokens = sddlTokens(flags, (token) => SDDL_ACE_FLAGS.has(token));
		let mask: number | undefined;
		if (/^0x[0-9a-f]{1,8}$/iu.test(rights)) {
			mask = Number.parseInt(rights.slice(2), 16);
		} else {
			mask = sddlTokens(rights, (token) => Object.hasOwn(SDDL_RIGHTS, token))?.reduce(
				(all, token) => (all | SDDL_RIGHTS[token]!) >>> 0,
				0,
			);
		}
		if (flagTokens === undefined || mask === undefined || rights === "") {
			return undefined;
		}
		entries.push({ allow: rule.allow, sid: rule.sid, mask, inheritOnly: flagTokens.includes("IO") });
	}
	return entries;
}

/** NT SERVICE\TrustedInstaller, which owns the system drive's root folder. */
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

const DELETE = 0x10000;
const FILE_DELETE_CHILD = 0x40;
const WRITE_DAC = 0x40000;
const WRITE_OWNER = 0x80000;
const GENERIC_ALL = 0x10000000;

/** What lets another account rename or replace a directory, or give itself that right. */
export type WindowsReplaceRight =
	| { kind: "owner"; sid: string }
	| { kind: "permissions" | "delete" | "delete-child"; sid: string }
	| { kind: "unverified" };

/**
 * Decide whether another account could rename or replace `security`'s directory, or anything in it, as a folder above
 * a private folder must not allow. That takes DELETE on the directory, FILE_DELETE_CHILD on the folder that holds it,
 * or ownership, WRITE_DAC, WRITE_OWNER or GENERIC_ALL on either, which let an account grant itself the rest. Rights
 * to create folders and files (what C:\ gives Authenticated Users) cannot remove an existing entry, and inherit-only
 * entries apply to new entries only, so neither counts. A volume root cannot be renamed, so DELETE on it does not
 * count. Trusted: this user, SYSTEM, Administrators and TrustedInstaller (owner of C:\). Exported as a pure function so
 * the decision table is testable on any host.
 */
export function evaluateWindowsDirectoryAbove(
	security: WindowsDirectorySecurity,
	volumeRoot: boolean,
): WindowsReplaceRight | undefined {
	const trusted = (sid: string): boolean =>
		sid === security.currentSid || sid === TRUSTED_INSTALLER_SID || TRUSTED_STATIC_SIDS.has(sid);
	if (!security.ownerSid.startsWith("S-1-")) {
		return { kind: "unverified" };
	}
	if (!trusted(security.ownerSid)) {
		return { kind: "owner", sid: security.ownerSid };
	}
	const entries = windowsAccessEntries(security);
	if (entries === undefined) {
		return { kind: "unverified" };
	}
	for (const entry of entries) {
		if (!entry.allow || entry.inheritOnly || trusted(entry.sid)) {
			continue;
		}
		if ((entry.mask & (WRITE_DAC | WRITE_OWNER | GENERIC_ALL)) !== 0) {
			return { kind: "permissions", sid: entry.sid };
		}
		if ((entry.mask & FILE_DELETE_CHILD) !== 0) {
			return { kind: "delete-child", sid: entry.sid };
		}
		if (!volumeRoot && (entry.mask & DELETE) !== 0) {
			return { kind: "delete", sid: entry.sid };
		}
	}
	return undefined;
}

/**
 * One PowerShell round trip: the caller's SID, the owner SID, the DACL in
 * SDDL form, and one `Allow|Deny;SID` line per resolved access rule. The path
 * travels through the environment rather than the command line so no quoting
 * rules apply to it.
 */
const READ_SECURITY_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"$acl = Get-Acl -LiteralPath $env:ATOMIC_SECURITY_QUERY_PATH",
	"$owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
	"$dacl = $acl.GetSecurityDescriptorSddlForm('Access')",
	"$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
	"$lines = @($user, $owner, $dacl)",
	"foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))" +
		' { $lines += "$($rule.AccessControlType);$($rule.IdentityReference.Value)" }',
	'[Console]::Out.Write(($lines -join "`n"))',
].join("; ");

/** Bounded wait for the security read; a wedged subprocess must not hang a spill. */
const READ_SECURITY_TIMEOUT_MS = 30_000;

export const VERIFICATION_PENDING_REASON = "its ownership is still being verified";

/** PowerShell hosts to try, most specific first: an absolute Windows
 * PowerShell path immune to a stripped `PATH`, then whichever of
 * `powershell.exe`/`pwsh.exe` the environment resolves. */
export function powershellCandidates(): string[] {
	const candidates: string[] = [];
	candidates.push(`${windowsDirectory()}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`);
	candidates.push("powershell.exe", "pwsh.exe");
	return candidates;
}

/** The environment for a PowerShell read: Windows PowerShell's, plus the path the read is for. */
function powershellEnvironment(path: string): NodeJS.ProcessEnv {
	return { ...windowsPowerShellEnvironment(), ATOMIC_SECURITY_QUERY_PATH: path };
}

function windowsDirectory(): string {
	return process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
}

async function neutralWorkingDirectory(): Promise<string | undefined> {
	try {
		return (await statAsync(windowsDirectory())).isDirectory() ? windowsDirectory() : undefined;
	} catch {
		return undefined;
	}
}

let lastReadFailure: string | undefined;

/** Test seam: why the most recent descriptor read returned `undefined`. */
export function getLastWindowsSecurityReadFailureForTesting(): string | undefined {
	return lastReadFailure;
}

type NativeSecurityReader = (path: string) => Promise<WindowsDirectorySecurity | null | undefined>;

let nativeReader: NativeSecurityReader | null | undefined;

function nativeSecurityReader(): NativeSecurityReader | null {
	if (nativeReader === undefined) {
		try {
			const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as {
				windowsDirectorySecurityAsync?: NativeSecurityReader;
			};
			nativeReader = binding.windowsDirectorySecurityAsync ?? null;
		} catch {
			nativeReader = null;
		}
	}
	return nativeReader;
}

async function readNatively(path: string): Promise<WindowsDirectorySecurity | null> {
	const native = nativeSecurityReader();
	if (native === null) {
		return null;
	}
	try {
		return (await native(path)) ?? null;
	} catch {
		return null;
	}
}

export interface ReadWindowsDirectorySecurityOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	background?: boolean;
	identity?: string;
	/** Read the descriptor afresh: neither join a read already in flight for this directory nor let later calls join this one. */
	fresh?: boolean;
}

type SecurityAttempt = { security: WindowsDirectorySecurity } | { failure: string };

type ChildStream = (Readable & Partial<Pick<Socket, "ref" | "unref">>) | null;

const outsideAnyCaller = AsyncLocalStorage.snapshot();

const sharedReads = new Map<string, SharedSecurityRead>();
const currentReadOwner = asyncScope<WeakRef<AbortSignal>>();
const ownedReads = new WeakMap<AbortSignal, Set<Promise<void>>>();
const activeReads = new Set<Promise<void>>();

export function trackWindowsDirectorySecurityWork<T>(operation: () => Promise<T>): Promise<T> {
	const owner = currentReadOwner.getStore()?.deref();
	const result = operation();
	const settled = result.then(
		() => undefined,
		() => undefined,
	);
	activeReads.add(settled);
	const pending = owner ? (ownedReads.get(owner) ?? new Set<Promise<void>>()) : undefined;
	if (owner && pending) ownedReads.set(owner, pending);
	pending?.add(settled);
	void settled.then(() => {
		activeReads.delete(settled);
		pending?.delete(settled);
	});
	return result;
}
const closingReads = new Set<SharedSecurityRead>();

export function withWindowsDirectorySecurityOwner<T>(
	signal: AbortSignal,
	operation: () => T,
	options: { inherit?: boolean } = {},
): T {
	const inheritedOwner = options.inherit ? currentReadOwner.getStore()?.deref() : undefined;
	return currentReadOwner.run(new WeakRef(inheritedOwner ?? signal), operation);
}

export async function drainWindowsDirectorySecurityReads(signal: AbortSignal): Promise<void> {
	const pending = ownedReads.get(signal);
	while (pending?.size) await Promise.all(pending);
}

class SharedSecurityRead {
	readonly result: Promise<WindowsDirectorySecurity | undefined>;
	private readonly controller = new AbortController();
	private waiters = 0;
	private foregroundWaiters = 0;
	private child: ChildProcess | undefined;
	private finished = false;
	private readonly path: string;
	private readonly key: string;

	constructor(path: string, key: string) {
		this.path = path;
		this.key = key;
		this.result = outsideAnyCaller(() => Promise.resolve().then(() => this.readCandidates())).finally(() => {
			if (sharedReads.get(key) === this) sharedReads.delete(key);
			this.finished = true;
			closingReads.delete(this);
		});
	}

	join(
		timeoutMs: number,
		signal: AbortSignal | undefined,
		background: boolean,
	): Promise<WindowsDirectorySecurity | undefined> {
		this.waiters += 1;
		if (!background) this.foregroundWaiters += 1;
		this.applyKeepAlive();
		return new Promise((resolve) => {
			let left = false;
			const leave = (security: WindowsDirectorySecurity | undefined) => {
				if (left) return;
				left = true;
				deadline.clear();
				signal?.removeEventListener("abort", stopWaiting);
				this.waiters -= 1;
				if (!background) this.foregroundWaiters -= 1;
				if (this.waiters === 0) {
					this.cancel();
					void this.result.then(
						() => resolve(security),
						() => resolve(undefined),
					);
				} else {
					this.applyKeepAlive();
					resolve(security);
				}
			};
			const stopWaiting = () => leave(undefined);
			const deadline = setLongTimeout(stopWaiting, timeoutMs, { ref: !background });
			signal?.addEventListener("abort", stopWaiting, { once: true });
			void this.result.then(leave, () => leave(undefined));
		});
	}

	cancel(): void {
		if (sharedReads.get(this.key) === this) sharedReads.delete(this.key);
		if (!this.finished) closingReads.add(this);
		this.controller.abort();
	}

	private async readCandidates(): Promise<WindowsDirectorySecurity | undefined> {
		if (this.controller.signal.aborted) return undefined;
		lastReadFailure = undefined;
		const security = await readNatively(this.path);
		if (this.controller.signal.aborted) return undefined;
		if (security !== null) return security;
		const failures: string[] = [];
		for (const executable of powershellCandidates()) {
			if (this.controller.signal.aborted) break;
			const attempt = await this.readWith(executable);
			if ("security" in attempt) return attempt.security;
			failures.push(attempt.failure);
		}
		lastReadFailure = failures.join(" | ");
		return undefined;
	}

	private async readWith(executable: string): Promise<SecurityAttempt> {
		const cwd = await neutralWorkingDirectory();
		const env = powershellEnvironment(this.path);
		const launch = await helperLaunchAsync(executable, { env, cwd });
		if (this.controller.signal.aborted) return { failure: `${executable}: aborted` };
		return new Promise((resolve) => {
			let child: ChildProcess;
			try {
				child = spawn(launch.file, ["-NoProfile", "-NonInteractive", "-Command", READ_SECURITY_SCRIPT], {
					cwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					...missingHelperOptions(launch),
				});
			} catch (error) {
				resolve({ failure: `${executable}: error=${error instanceof Error ? error.message : String(error)}` });
				return;
			}
			this.child = child;
			this.applyKeepAlive();
			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
			child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
			let settled = false;
			const settle = (attempt: SecurityAttempt) => {
				if (settled) return;
				settled = true;
				this.child = undefined;
				this.controller.signal.removeEventListener("abort", stop);
				resolve(attempt);
			};
			let failure: string | undefined;
			let stopping = false;
			const stop = () => {
				failure ??= `${executable}: aborted`;
				if (stopping) return;
				stopping = true;
				child.ref();
				child.kill();
				child.stdout?.destroy();
				child.stderr?.destroy();
			};
			this.controller.signal.addEventListener("abort", stop, { once: true });
			const fail = (error: Error) => {
				failure ??= `${executable}: error=${error.message}`;
				stop();
			};
			child.on("error", fail);
			child.stdout?.on("error", fail);
			child.stderr?.on("error", fail);
			child.once("close", (status, signal) => {
				if (failure !== undefined) {
					settle({ failure });
					return;
				}
				const output = Buffer.concat(stdout).toString("utf8");
				if (status !== 0) {
					const detail = Buffer.concat(stderr).toString("utf8").trim().slice(0, 500);
					settle({ failure: `${executable}: status=${status} signal=${signal} stderr=${detail}` });
					return;
				}
				const security = parseSecurityOutput(output);
				settle(
					security === undefined
						? { failure: `${executable}: unparseable output ${JSON.stringify(output.slice(0, 500))}` }
						: { security },
				);
			});
		});
	}

	private applyKeepAlive(): void {
		const child = this.child;
		if (child === undefined) return;
		const keepAlive = this.foregroundWaiters > 0;
		if (keepAlive) child.ref();
		else child.unref();
		const streams: ChildStream[] = [child.stdout, child.stderr];
		for (const stream of streams) {
			if (keepAlive) stream?.ref?.();
			else stream?.unref?.();
		}
	}
}

/**
 * Read the security descriptor of `path` without blocking the main thread, or
 * `undefined` when it cannot be read (access denied, missing PowerShell, the
 * timeout, an aborted signal). Callers treat `undefined` as unverifiable and
 * refuse the directory.
 */
export function readWindowsDirectorySecurityAsync(
	path: string,
	options: ReadWindowsDirectorySecurityOptions = {},
): Promise<WindowsDirectorySecurity | undefined> {
	return trackWindowsDirectorySecurityWork(async () => {
		const owner = currentReadOwner.getStore()?.deref();
		const signal = owner && options.signal ? AbortSignal.any([owner, options.signal]) : (owner ?? options.signal);
		if (signal?.aborted) return undefined;
		const generation = stateGeneration;
		const resolvedPath = resolve(path);
		const identity = options.identity ?? (await identityOfAsync(resolvedPath));
		if (identity === undefined || signal?.aborted || generation !== stateGeneration) return undefined;
		const key = `${identity}\0${resolvedPath}`;
		let read = options.fresh ? undefined : sharedReads.get(key);
		if (read === undefined) {
			read = new SharedSecurityRead(resolvedPath, key);
			if (!options.fresh) sharedReads.set(key, read);
		}
		return read.join(options.timeoutMs ?? READ_SECURITY_TIMEOUT_MS, signal, options.background ?? false);
	});
}

function parseSecurityOutput(stdout: string): WindowsDirectorySecurity | undefined {
	const [currentSid, ownerSid, dacl, ...ruleLines] = stdout.split("\n").map((line) => line.trim());
	if (!currentSid || !ownerSid || dacl === undefined) {
		return undefined;
	}
	const accessRules: WindowsAccessRule[] = [];
	for (const line of ruleLines) {
		if (line.length === 0) {
			continue;
		}
		const [type, sid] = line.split(";");
		if ((type !== "Allow" && type !== "Deny") || !sid) {
			return undefined;
		}
		accessRules.push({ allow: type === "Allow", sid });
	}
	return { currentSid, ownerSid, dacl, accessRules };
}

type SecurityReader = (
	path: string,
	options: ReadWindowsDirectorySecurityOptions,
) => WindowsDirectorySecurity | undefined | Promise<WindowsDirectorySecurity | undefined>;

let securityReader: SecurityReader = readWindowsDirectorySecurityAsync;

let stateGeneration = 0;

/**
 * Verified paths mapped to the identity of the directory verified there: its volume, file ID and creation time. A
 * directory recreated at the path is a new file with a new ID; the creation time alone would not tell, since NTFS gives
 * a name recreated within seconds of its deletion the old creation time back ("tunneling").
 */
const verifiedPaths = new Map<string, string>();

/** The identity of the directory at `path`, or `undefined` when it cannot be read. */
function identityOf(path: string): string | undefined {
	try {
		const stat = statSync(path, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
	} catch {
		return undefined;
	}
}

async function identityOfAsync(path: string): Promise<string | undefined> {
	try {
		const stat = await statAsync(path, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
	} catch {
		return undefined;
	}
}

/** True when `path` was verified in this process and is still the directory verified there. */
function stillVerified(path: string, identity: string | undefined): boolean {
	return identity !== undefined && verifiedPaths.get(path) === identity;
}

function verifiedWithoutReading(path: string, identity: string): boolean {
	if (stillVerified(path, identity)) {
		return true;
	}
	const parent = dirname(path);
	if (parent !== path && stillVerified(parent, identityOf(parent))) {
		verifiedPaths.set(path, identity);
		return true;
	}
	return false;
}

/**
 * Verify `path` as adoptable, returning the refusal reason when it is not.
 *
 * The descriptor is read natively, with an asynchronous PowerShell fallback, once per private root per process:
 *
 * - A directory verified in this process is trusted for the rest of it while it is the same directory (same file ID and
 *   creation time). Only its owner or an administrator can change its DACL (the verified DACL grants nobody else that
 *   right), and both can already reach everything below it, so an in-place edit by one of them is not read again. A
 *   directory swapped underneath the path is a new file and is read again, and so is one swapped while it was read.
 * - A directory inside a verified one needs no read of its own. The verified DACL lets only trusted principals create
 *   entries in it, and grants nobody else access through inheritance either, since an inheritable entry for another
 *   account refuses the parent itself; so a directory inside it was made by a trusted principal and starts private.
 *
 * The symlink/directory checks in `session-temp-dir.ts` still run on every use. A failure is never cached, so a
 * transient read error does not permanently disable spills.
 */
export function verifyWindowsDirectorySecurityAsync(
	path: string,
	signal?: AbortSignal,
	options: { background?: boolean } = {},
): Promise<string | undefined> {
	return trackWindowsDirectorySecurityWork(async () => {
		const generation = stateGeneration;
		const resolvedPath = resolve(path);
		const identity = await identityOfAsync(resolvedPath);
		if (identity === undefined || generation !== stateGeneration) return "its ownership could not be verified";
		if (stillVerified(resolvedPath, identity)) return undefined;
		const parent = dirname(resolvedPath);
		const inherited = parent !== resolvedPath && stillVerified(parent, await identityOfAsync(parent));
		if (generation !== stateGeneration) return "its ownership could not be verified";
		if (!inherited) {
			const security = await securityReader(resolvedPath, { signal, background: options.background, identity });
			if (security === undefined) return "its ownership could not be verified";
			const refusal = evaluateWindowsDirectorySecurity(security);
			if (generation !== stateGeneration) return refusal ?? "its ownership could not be verified";
			if (refusal !== undefined) {
				if (verifiedPaths.get(resolvedPath) === identity) verifiedPaths.delete(resolvedPath);
				return refusal;
			}
		}
		if ((await identityOfAsync(resolvedPath)) !== identity || generation !== stateGeneration)
			return "its ownership could not be verified";
		verifiedPaths.set(resolvedPath, identity);
		return undefined;
	});
}

export function verifyWindowsDirectorySecurity(
	path: string,
	options: { startVerification?: boolean } = {},
): string | undefined {
	const resolvedPath = resolve(path);
	const identity = identityOf(resolvedPath);
	if (identity === undefined) {
		return "its ownership could not be verified";
	}
	if (verifiedWithoutReading(resolvedPath, identity)) {
		return undefined;
	}
	if (options.startVerification !== false) {
		verifyWindowsDirectorySecurityAsync(resolvedPath, undefined, { background: true }).catch(() => undefined);
	}
	return VERIFICATION_PENDING_REASON;
}

export async function waitForWindowsDirectorySecurityReadsForTesting(): Promise<void> {
	while (activeReads.size || sharedReads.size || closingReads.size) {
		await Promise.all([...activeReads, ...[...sharedReads.values(), ...closingReads].map((read) => read.result)]);
	}
}

/** Test seam: substitute the descriptor reader; pass `undefined` to restore. */
export function setWindowsDirectorySecurityReaderForTesting(reader: SecurityReader | undefined): void {
	securityReader = reader ?? readWindowsDirectorySecurityAsync;
}

/** Test seam: forget verified paths and cancel reads in flight so a suite can re-drive verification. */
export function resetWindowsDirectorySecurityStateForTesting(): void {
	stateGeneration += 1;
	verifiedPaths.clear();
	for (const read of [...sharedReads.values()]) read.cancel();
	sharedReads.clear();
	lastReadFailure = undefined;
	securityReader = readWindowsDirectorySecurityAsync;
}
