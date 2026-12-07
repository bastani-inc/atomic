import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "fs";
import { renameWithRetry } from "./rename-retry.js";

const REFUSED_RENAME_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EBUSY"]);

/**
 * Writes `content` to `path` whole: under a name of its own beside it, then renamed over it, so a process that reads
 * `path` at that moment finds the old content or the new, never an empty or half-written file. A write that cannot be
 * staged beside `path` fails and leaves `path` as it was. Only when Windows keeps refusing the rename past its retries
 * (another program holds the file) is the file written in place instead, as it was before.
 */
export function writeFileWholeSync(path: string, content: string, options: { readonly mode?: number } = {}): void {
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const writeOptions = options.mode === undefined ? undefined : { mode: options.mode };
  try {
    writeFileSync(temporary, content, writeOptions);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  try {
    renameWithRetry(temporary, path);
    return;
  } catch (error) {
    rmSync(temporary, { force: true });
    if (process.platform !== "win32" || !REFUSED_RENAME_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
      throw error;
    }
  }
  writeFileSync(path, content, writeOptions);
}
