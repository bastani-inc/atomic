import { appendFileSync } from "node:fs";

// D3 probe (not for merge): what happens to each queued message that carries a smoke progress update.
const FILE = process.env.ATOMIC_D3_PROBE;

export function d3Probe(event: string, messages: readonly unknown[], extra: Record<string, unknown> = {}): void {
	if (!FILE) return;
	for (const message of messages) {
		const record = message as { role?: string; customType?: string; content?: unknown };
		const text = JSON.stringify(record?.content ?? "");
		const progress = /SMOKE-PROGRESS (s\d+g\d+) (\d+)/.exec(text);
		const broadcast = /SMOKE-BROADCAST (\d+) \d{13}/.exec(text);
		const match = progress ?? (broadcast ? [broadcast[0], "b", broadcast[1]] : null);
		if (!match) continue;
		try {
			appendFileSync(
				FILE,
				`${JSON.stringify({ at: Date.now(), event, id: `${match[1]}:${match[2]}`, role: record.role, customType: record.customType, ...extra })}\n`,
			);
		} catch {}
	}
}
