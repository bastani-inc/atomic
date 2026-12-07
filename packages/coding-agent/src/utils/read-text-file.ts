import { type PathOrFileDescriptor, readFileSync } from "node:fs";

/**
 * A file's text, read as bytes and then decoded as UTF-8: what `readFileSync(path, "utf8")` returns. Node 24.21 to
 * 24.23 abort the whole process, with heap corruption, when that call reads a file another process is rewriting in
 * place (cutting it to nothing, then writing it again), as editors and other programs do with settings, trust, session,
 * lock and state files. Reading the bytes first never takes that path. Use this for every synchronous read of a file's
 * text; `path` may be an open file descriptor.
 */
export function readTextFileSync(path: PathOrFileDescriptor): string {
	return readFileSync(path).toString("utf8");
}
