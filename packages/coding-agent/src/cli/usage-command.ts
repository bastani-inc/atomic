import { replaceControlCharacters, stripTerminalSequences } from "@bastani/atomic-tui";
import { mergeSameAccountUsage, type SubscriptionUsageReport } from "../core/subscription-usage.js";
import {
	usageExtras,
	usageObservationLabel,
	usageResetLabel,
	usageServiceName,
	usageWindowLabel,
} from "../core/subscription-usage-format.js";

export function formatUsageReport(report: SubscriptionUsageReport): string {
	if (!report.accounts.length) return "No signed-in accounts. Use `atomic auth login` to connect one.\n";
	const now = Date.now();
	const safe = (text: string) => replaceControlCharacters(stripTerminalSequences(text));
	const text = mergeSameAccountUsage(report.accounts)
		.map((account) => {
			const lines = [`${safe(`${account.name} (${account.provider})`)}${account.current ? " · Current" : ""}`];
			if (account.sameAccount?.length) {
				lines.push(`  Same account as ${account.sameAccount.map((login) => safe(login.provider)).join(", ")}`);
			}
			if (account.status !== "ready") {
				lines.push(`  ${account.message}`);
				if (account.status === "unavailable" && account.usageUrl && !account.message.includes(account.usageUrl)) {
					lines.push(`  Not available. See usage in ${usageServiceName(account.usageUrl)}: ${account.usageUrl}`);
				}
			} else {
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
