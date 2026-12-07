import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";

/** How long a rename Windows refuses while another program holds the file is tried again, 20 ms apart. */
const RENAME_ATTEMPTS = 100;
const RENAME_RETRY_MS = 20;
const REFUSED_RENAME_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EBUSY"]);

/**
 * Writes `content` to `path` whole: under a name of its own beside it, then renamed over it, so another process
 * reading `path` at that moment finds the old content or the new, never an empty or half-written file. When Windows
 * keeps refusing the rename (another program holds the file), the file is written in place instead, as before.
 */
export async function writeFileWhole(path: string, content: string): Promise<void> {
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, "utf-8");
		for (let attempt = 1; ; attempt++) {
			try {
				await rename(temporary, path);
				return;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? "";
				if (process.platform !== "win32" || !REFUSED_RENAME_CODES.has(code)) throw error;
				if (attempt === RENAME_ATTEMPTS) break;
				await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS));
			}
		}
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	await rm(temporary, { force: true });
	await writeFile(path, content, "utf-8");
}
