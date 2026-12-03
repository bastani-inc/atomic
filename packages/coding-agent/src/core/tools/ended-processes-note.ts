import type { EndedProcesses } from "../tasks/contracts.js";

function keepOpenExample(shell: "bash" | "powershell"): string {
	if (shell === "powershell") return "agent-desktop launch <app>; Start-Sleep -Seconds 86400";
	return `agent-desktop launch <app>; ${process.platform === "darwin" ? "sleep 86400" : "sleep infinity"}`;
}

export function withEndedProcessesNote(
	text: string,
	ended: EndedProcesses | undefined,
	shell: "bash" | "powershell",
	starter: "this call" | "this command",
): string {
	if (!ended || ended.count === 0) return text;
	const more = ended.count - ended.names.length;
	const listed = `${ended.names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
	return `${text}${text.endsWith("\n") ? "\n" : "\n\n"}Ended ${ended.count} ${ended.count === 1 ? "process" : "processes"} ${starter} started (${listed}). To keep a process running across calls, start it in a background call that stays open, such as \`${keepOpenExample(shell)}\` with wait: { kind: "background" }, and stop that task with kill when you are done.`;
}
