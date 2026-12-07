/**
 * Copies `LICENSE` and `NOTICE` (`LicenseRef-blockdiff`) into every generated
 * `packages/natives/npm/<target>/` platform package directory and lists both in each
 * platform `package.json`'s `files` array so every published `@bastani/atomic-natives-*`
 * package ships the provenance notice beside its compiled `.node` binary.
 */

import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	type Dirent,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function errnoCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;
}

function readRegularFileOrMissing(filePath: string): Buffer | undefined {
	const noFollow = process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
	const nonBlock = process.platform !== "win32" && typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
	let fd: number;
	try {
		fd = openSync(filePath, constants.O_RDONLY | noFollow | nonBlock);
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return undefined;
		throw error;
	}
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile()) {
			throw new Error(`Refusing to read non-regular file: ${filePath}`);
		}
		if (process.platform === "win32") {
			const listed = lstatSync(filePath, { bigint: true });
			if (listed.isSymbolicLink() || !listed.isFile() || listed.dev !== opened.dev || listed.ino !== opened.ino) {
				throw new Error(`Refusing to read symbolic link or replaced file: ${filePath}`);
			}
		}
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

function writeFileAtomicSync(destPath: string, data: Buffer | string, mode = 0o644): void {
	const tmpPath = join(dirname(destPath), `.${basename(destPath)}.${process.pid}.${randomUUID()}.tmp`);
	const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
	let closed = false;
	try {
		writeFileSync(fd, data);
		closeSync(fd);
		closed = true;
		renameSync(tmpPath, destPath);
	} catch (error) {
		if (!closed) closeSync(fd);
		try {
			unlinkSync(tmpPath);
		} catch {}
		throw error;
	}
}

function stagePlatformNotices(packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")): number {
	const npmDir = join(packageRoot, "npm");
	const noticeSrc = join(packageRoot, "NOTICE");
	const licenseSrc = join(packageRoot, "LICENSE");

	const noticeBytes = readRegularFileOrMissing(noticeSrc);
	if (noticeBytes === undefined) {
		throw new Error(`Missing required notice file: ${noticeSrc}`);
	}
	const licenseBytes = readRegularFileOrMissing(licenseSrc);

	let entries: Dirent[];
	try {
		entries = readdirSync(npmDir, { withFileTypes: true });
	} catch (error) {
		if (errnoCode(error) === "ENOENT") {
			throw new Error(`Missing generated npm platform directory: ${npmDir}`);
		}
		throw error;
	}

	let staged = 0;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const targetDir = join(npmDir, entry.name);
		const manifestPath = join(targetDir, "package.json");
		const manifestBytes = readRegularFileOrMissing(manifestPath);
		if (manifestBytes === undefined) continue;

		const manifest = JSON.parse(manifestBytes.toString("utf8")) as {
			files?: string[];
			[key: string]: unknown;
		};
		writeFileAtomicSync(join(targetDir, "NOTICE"), noticeBytes);
		if (licenseBytes !== undefined) {
			writeFileAtomicSync(join(targetDir, "LICENSE"), licenseBytes);
		}
		const files = Array.isArray(manifest.files) ? [...manifest.files] : [];
		if (!files.includes("NOTICE")) files.push("NOTICE");
		if (licenseBytes !== undefined && !files.includes("LICENSE")) files.push("LICENSE");
		manifest.files = files;
		writeFileAtomicSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
		staged += 1;
	}

	if (staged === 0) {
		throw new Error(`No platform packages found in ${npmDir}`);
	}
	return staged;
}

if (import.meta.main) {
	stagePlatformNotices();
}
