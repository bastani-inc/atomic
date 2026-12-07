import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "fs";
import { renameWithRetry } from "./rename-retry.js";

/**
 * Writes `content` to `path` whole: under a name of its own beside it, then renamed over it, so a process that reads
 * `path` at that moment finds the old content or the new, never an empty or half-written file. When Windows keeps
 * refusing the rename (another program holds the file), the file is written in place instead, as it was before.
 */
export function writeFileWholeSync(path: string, content: string, options: { readonly mode?: number } = {}): void {
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, options.mode === undefined ? undefined : { mode: options.mode });
    renameWithRetry(temporary, path);
    return;
  } catch (error) {
    rmSync(temporary, { force: true });
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!["EACCES", "EPERM", "EBUSY"].includes(code)) throw error;
  }
  writeFileSync(path, content, options.mode === undefined ? undefined : { mode: options.mode });
}
