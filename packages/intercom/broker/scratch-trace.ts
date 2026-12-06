// Temporary measurement (scratch branch only): when ATOMIC_INTERCOM_TRACE_DIR is set, each broker appends its routing
// and delivery decisions there, one JSON line each, asynchronously.
import { appendFile } from "node:fs";
import { join } from "node:path";

const directory = process.env.ATOMIC_INTERCOM_TRACE_DIR;

export function trace(event: string, data: Record<string, unknown>): void {
	if (!directory) return;
	const line = `${JSON.stringify({ t: Date.now(), hr: performance.now(), pid: process.pid, event, ...data })}\n`;
	appendFile(join(directory, `trace-${process.pid}.jsonl`), line, () => {});
}
