import { appendFileSync } from "node:fs";

// D3 probe (not for merge): what happens to each queued message that carries a smoke progress update.
const FILE = process.env.ATOMIC_D3_PROBE;

export function d3Probe(event: string, messages: readonly unknown[], extra: Record<string, unknown> = {}): void {
	if (!FILE) return;
	for (const message of messages) {
		const record = message as { role?: string; customType?: string; content?: unknown };
		const match = /SMOKE-PROGRESS (s\d+g\d+) (\d+)/.exec(JSON.stringify(record?.content ?? ""));
		if (!match) continue;
		try {
			appendFileSync(
				FILE,
				`${JSON.stringify({ at: Date.now(), event, id: `${match[1]}:${match[2]}`, role: record.role, customType: record.customType, ...extra })}\n`,
			);
		} catch {}
	}
}
