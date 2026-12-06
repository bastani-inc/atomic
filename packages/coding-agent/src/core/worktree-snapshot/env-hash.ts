import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type * as native from "@bastani/atomic-natives";
import { createModuleRequire } from "../../utils/module-require.js";
import { unreadablePathError } from "./errors.ts";
import type { SnapshotBlob } from "./types.ts";

/** Root-relative files whose content decides a checkout's installed dependencies and toolchain. */
export const ENVIRONMENT_INPUT_FILES: readonly string[] = Object.freeze(
	[
		".devcontainer.json",
		".devcontainer/Dockerfile",
		".devcontainer/devcontainer.json",
		".mise.toml",
		".node-version",
		".nvmrc",
		".python-version",
		".tool-versions",
		"Cargo.lock",
		"Gemfile.lock",
		"Pipfile.lock",
		"bun.lock",
		"bun.lockb",
		"composer.lock",
		"flake.lock",
		"go.sum",
		"mise.toml",
		"npm-shrinkwrap.json",
		"package-lock.json",
		"pnpm-lock.yaml",
		"poetry.lock",
		"rust-toolchain",
		"rust-toolchain.toml",
		"uv.lock",
		"yarn.lock",
	].sort(),
);

export function sha256Hex(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

export function snapshotBlob(data: Uint8Array): SnapshotBlob {
	return { hash: sha256Hex(data), data };
}

let nativeFileHashes: typeof native.blockdiffBlockHashes | null | undefined;
/** The native file hasher, or null when the native module cannot be loaded or predates it, as after an in-place update. */
function loadNativeFileHashes(): typeof native.blockdiffBlockHashes | null {
	if (nativeFileHashes === undefined) {
		try {
			const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as Partial<typeof native>;
			nativeFileHashes = binding.blockdiffBlockHashes ?? null;
		} catch {
			nativeFileHashes = null;
		}
	}
	return nativeFileHashes;
}

/**
 * {@link sha256Hex} of the file at `path`. The native module reads and hashes it on one of its own threads, so a large
 * file, such as a checkout's Git index, does not hold the main thread (#7133); without it, the file is hashed here.
 */
export async function sha256OfFile(path: string): Promise<string> {
	const hashes = loadNativeFileHashes();
	return hashes === null ? sha256Hex(await readFile(path)) : (await hashes(path)).fileSha256;
}

/** SHA-256 over each present input's path and content hash, so equal dependency inputs give equal hashes anywhere. */
export async function computeEnvironmentHash(root: string): Promise<string> {
	const hash = createHash("sha256").update("atomic-env-v1\n");
	for (const path of ENVIRONMENT_INPUT_FILES) {
		let content: Buffer;
		try {
			content = await readFile(join(root, path));
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") continue;
			throw unreadablePathError(join(root, path), error);
		}
		hash.update(`${path}\0${sha256Hex(content)}\n`);
	}
	return hash.digest("hex");
}
