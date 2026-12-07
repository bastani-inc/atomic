import { mkdtempSync, realpathSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The file systems Atomic reads a mount helper's memory files from (tmpfs, ext4, XFS): each reports a file's data runs. */
const MEMORY_FILE_SYSTEMS = new Set([0x01021994, 0xef53, 0x58465342]);

function holdsMemoryFiles(folder: string): boolean {
	try {
		return MEMORY_FILE_SYSTEMS.has(statfsSync(folder).type);
	} catch {
		return false;
	}
}

/**
 * Where tests make the memory files a mount helper hands over: `/dev/shm` (tmpfs, where a helper keeps them), or else
 * the temporary folder, whichever is on a file system Atomic reads them from. `undefined` off Linux, or when neither is,
 * as in a container whose temporary folder is overlayfs, so the tests that need memory files skip there.
 */
export const memoryFilesRoot: string | undefined =
	process.platform !== "linux"
		? undefined
		: (() => {
				const folder = ["/dev/shm", tmpdir()].find(holdsMemoryFiles);
				return folder === undefined ? undefined : realpathSync(folder);
			})();

const made: string[] = [];

/** A new private folder under {@link memoryFilesRoot}, removed by {@link removeMemoryFilesFolders}. */
export function makeMemoryFilesFolder(prefix: string): string {
	if (memoryFilesRoot === undefined) throw new Error("No folder on tmpfs, ext4 or XFS to make memory files in.");
	const folder = mkdtempSync(join(memoryFilesRoot, prefix));
	made.push(folder);
	return folder;
}

export function removeMemoryFilesFolders(): void {
	for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
}
