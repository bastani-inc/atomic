/**
 * Persistent verified-object memo for zero-download deduplication.
 *
 * Records `(location, key, sha256, size, token)` ONLY after full integrity verification
 * (verified upload-time commit or full streaming SHA-256 read-back), where `token` is a
 * strong backend version identifier guaranteed to change on any write to the object's
 * bytes (Azure ETag, S3 ETag, GCS generation), compared exactly. `location` is the store's
 * `snapshotCacheNamespace`, so two endpoints (or encryption keys) serving the same URL never share a record.
 *
 * On dedupe, a HEAD whose version token and size match a recorded entry proves the object
 * has not been overwritten since full verification, avoiding redundant multi-megabyte
 * downloads. Any mismatch (tampered/overwritten object) or missing memo triggers full
 * streaming SHA-256 read-back verification.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { boundCacheRoot } from "./cache-root.js";

const MAX_MEMORY_ENTRIES = 4096;
const MAX_MEMO_FILE_BYTES = 64 * 1024;

interface VerifiedMemoRecord {
	readonly version: 2;
	readonly location: string;
	readonly key: string;
	readonly sha256: string;
	readonly size: number;
	readonly token: string;
	readonly verifiedAt: string;
}

/**
 * Returns a strong version token (an ETag or generation) without its surrounding quotes, keeping its case so that
 * tokens compare exactly. A weak validator (`W/"..."`) or an empty token returns undefined: it never proves the
 * bytes are unchanged, so it is never recorded or matched.
 */
export function strongVersionToken(token: string | undefined): string | undefined {
	const trimmed = token?.trim();
	if (trimmed === undefined || trimmed.startsWith("W/")) return undefined;
	const unquoted =
		trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
	return unquoted.length > 0 ? unquoted : undefined;
}

function memoFileName(location: string, key: string): string {
	return `${createHash("sha256").update(`${location}\0${key}`).digest("hex")}.json`;
}

export class SnapshotVerifiedMemo {
	private readonly location: string;
	private readonly cacheDir: string | undefined;
	private readonly entries = new Map<string, VerifiedMemoRecord>();

	/** `location` is the store's `snapshotCacheNamespace`. */
	constructor(location: string, cacheDir?: string) {
		this.location = location;
		const trimmed = cacheDir?.trim();
		this.cacheDir = trimmed ? resolve(trimmed) : undefined;
	}

	/**
	 * The memo directory under the cache root bound on first use, checked on every call to be a real directory;
	 * undefined (memory only) when there is no cache directory or it can't be used safely.
	 */
	private async memoDir(): Promise<string | undefined> {
		if (this.cacheDir === undefined) return undefined;
		const root = await boundCacheRoot(this.cacheDir);
		if (root === undefined) return undefined;
		const dir = join(root, "verified-memo");
		await mkdir(dir, { mode: 0o700 }).catch(() => {});
		return (await lstat(dir).catch(() => undefined))?.isDirectory() ? dir : undefined;
	}

	private setMemory(key: string, record: VerifiedMemoRecord): void {
		this.entries.delete(key);
		this.entries.set(key, record);
		while (this.entries.size > MAX_MEMORY_ENTRIES) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	private matches(
		record: VerifiedMemoRecord | undefined,
		key: string,
		expectedSha256: string,
		expectedSize: number,
		normToken: string,
	): boolean {
		return (
			record !== undefined &&
			record.version === 2 &&
			record.location === this.location &&
			record.key === key &&
			record.sha256 === expectedSha256 &&
			record.size === expectedSize &&
			record.token === normToken
		);
	}

	async has(key: string, expectedSha256: string, expectedSize: number, token: string | undefined): Promise<boolean> {
		const normToken = strongVersionToken(token);
		if (normToken === undefined) return false;

		const inMem = this.entries.get(key);
		if (this.matches(inMem, key, expectedSha256, expectedSize, normToken)) {
			this.setMemory(key, inMem!);
			return true;
		}

		const memoDir = await this.memoDir();
		if (memoDir === undefined) return false;
		const path = join(memoDir, memoFileName(this.location, key));
		const noFollow =
			process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
		const nonBlock =
			process.platform !== "win32" && typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await open(path, constants.O_RDONLY | noFollow | nonBlock);
		} catch {
			return false;
		}
		try {
			const opened = await handle.stat({ bigint: true });
			if (!opened.isFile() || opened.size > BigInt(MAX_MEMO_FILE_BYTES)) return false;
			if (process.platform === "win32") {
				const listed = await lstat(path, { bigint: true });
				if (listed.isSymbolicLink() || !listed.isFile() || listed.dev !== opened.dev || listed.ino !== opened.ino)
					return false;
			}
			const buf = Buffer.allocUnsafe(MAX_MEMO_FILE_BYTES + 1);
			let totalRead = 0;
			while (totalRead < buf.length) {
				const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, totalRead);
				if (bytesRead === 0) break;
				totalRead += bytesRead;
			}
			if (totalRead > MAX_MEMO_FILE_BYTES) return false;
			const raw = buf.toString("utf8", 0, totalRead);
			const parsed = JSON.parse(raw) as Partial<VerifiedMemoRecord>;
			if (
				parsed.version === 2 &&
				parsed.location === this.location &&
				parsed.key === key &&
				parsed.sha256 === expectedSha256 &&
				parsed.size === expectedSize &&
				parsed.token === normToken &&
				typeof parsed.verifiedAt === "string"
			) {
				const valid: VerifiedMemoRecord = {
					version: 2,
					location: parsed.location,
					key: parsed.key,
					sha256: parsed.sha256,
					size: parsed.size,
					token: parsed.token,
					verifiedAt: parsed.verifiedAt,
				};
				this.setMemory(key, valid);
				return true;
			}
		} catch {
			// Missing or unreadable memo file falls back safely to full read-back verification.
		} finally {
			await handle.close();
		}
		return false;
	}

	async record(key: string, sha256: string, size: number, token: string | undefined): Promise<void> {
		const normToken = strongVersionToken(token);
		if (normToken === undefined) return;
		const rec: VerifiedMemoRecord = {
			version: 2,
			location: this.location,
			key,
			sha256,
			size,
			token: normToken,
			verifiedAt: new Date().toISOString(),
		};
		this.setMemory(key, rec);

		const memoDir = await this.memoDir();
		if (memoDir === undefined) return;
		const target = join(memoDir, memoFileName(this.location, key));
		const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await open(tmp, "wx", 0o600);
		} catch {
			return;
		}
		let closed = false;
		try {
			await handle.writeFile(JSON.stringify(rec), "utf8");
			await handle.close();
			closed = true;
			await rename(tmp, target);
		} catch {
			if (!closed) await handle.close().catch(() => {});
			await unlink(tmp).catch(() => {});
		}
	}

	/**
	 * Updates a verified memo entry when a metadata-only touch rotates a backend's ETag
	 * conditionally (`If-Match: oldToken`) without altering the underlying bytes.
	 */
	async rotateToken(
		key: string,
		expectedSha256: string,
		expectedSize: number,
		oldToken: string | undefined,
		newToken: string | undefined,
	): Promise<void> {
		const normNew = strongVersionToken(newToken);
		if (normNew === undefined) return;
		if (!(await this.has(key, expectedSha256, expectedSize, oldToken))) return;
		await this.record(key, expectedSha256, expectedSize, normNew);
	}
}
