import { replaceControlCharacters, stripTerminalSequences } from "@bastani/atomic-tui";
import type { SubscriptionUsageReport } from "../core/subscription-usage.js";
import {
	usageExtras,
	usageObservationLabel,
	usageResetLabel,
	usageWindowLabel,
} from "../core/subscription-usage-format.js";

export function formatUsageReport(report: SubscriptionUsageReport): string {
	if (!report.accounts.length) return "No signed-in accounts. Use `atomic auth login` to connect one.\n";
	const now = Date.now();
	const text = report.accounts
		.map((account) => {
			const label = replaceControlCharacters(stripTerminalSequences(`${account.name} (${account.provider})`));
			const lines = [`${label}${account.current ? " · Current" : ""}`];
			if (account.status !== "ready") lines.push(`  ${account.message}`);
			else {
				if (account.source === "recent_response") lines.push(`  From a recent response. ${account.message}`);
				if (account.source === "last_request" || (account.source === "stored" && account.limitReached)) {
					lines.push(`  ${usageObservationLabel(account)}`);
				}
				for (const window of account.windows) {
					lines.push(
						`  ${usageWindowLabel(window)}: ${window.usedPercent}% used · ${usageResetLabel(window, now)}`,
					);
				}
				for (const extra of usageExtras(account, now)) lines.push(`  ${extra}`);
			}
			return lines.join("\n");
		})
		.join("\n\n");
	return `${text}\n`;
}
