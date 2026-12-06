/**
 * Transcript presentation for a `kill` receipt: one status line. Raw receipts and internal ids never appear. A shell
 * command's own call and result, waits included, are drawn by the shared tool-block renderers.
 *
 * Roles follow DESIGN.md: success, error, warning and dim carry the state and `·` separates facts. The mark is the one
 * the agent panel and `/tasks` show the task's state with. The status reads the same without color, which the theme
 * drops when `NO_COLOR` is set.
 */
import { type Container, Text } from "@bastani/atomic-tui";
import { TASK_MARKS } from "../../modes/interactive/components/task-marks.ts";
import { theme } from "../../modes/interactive/theme/theme.js";
import type { CancelReceipt } from "../tasks/contracts.js";
import { getTextOutput, invalidArgText, str } from "./render-utils.ts";
import { cancelReceiptStatus, cleanupFailureSummary, presentTaskError, type TaskStatus } from "./shell-task-status.ts";

type ResultContent = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

function statusLine(status: TaskStatus): string {
	const head = `${theme.fg(status.mark.color, status.mark.glyph)} ${theme.fg(status.tone, status.label)}`;
	const detail = status.detail ? theme.fg("dim", " · ") + theme.fg("muted", status.detail) : "";
	return head + detail;
}

function addErrorLines(component: Container, headline: string, hint: string | undefined): void {
	const heading = `✗ ${headline}`;
	component.addChild(new Text(theme.fg("error", heading), 0, 0));
	if (hint) component.addChild(new Text(theme.fg("dim", hint), 0, 0));
}

export function formatKillCall(args: { id?: unknown } | undefined): string {
	const id = str(args?.id);
	const target = id === null ? invalidArgText(theme) : id || theme.fg("toolOutput", "...");
	return theme.fg("toolTitle", theme.bold(`kill ${target}`));
}

/** Rebuild the row of a `kill` result from its receipt, or from the failure text when the call was rejected. */
export function rebuildKillResult(
	component: Container,
	result: { content: ResultContent; details?: CancelReceipt },
	view: { isError: boolean; taskId: string | undefined },
): void {
	component.clear();
	const text = getTextOutput(result, false).trim();
	const error = view.isError ? presentTaskError(text, view.taskId) : undefined;
	if (error) {
		addErrorLines(component, error.headline, error.hint);
		return;
	}
	const receipt = result.details;
	// A rejected call carries empty details, so only a real receipt has an execution to describe.
	if (!receipt?.execution) {
		component.addChild(new Text(theme.fg("toolOutput", text), 0, 0));
		return;
	}
	component.addChild(new Text(statusLine(cancelReceiptStatus(receipt)), 0, 0));
	const failure = cleanupFailureSummary(receipt.cleanup);
	if (failure)
		component.addChild(
			new Text(
				statusLine({ mark: TASK_MARKS.failed, tone: "error", label: "cleanup failed", detail: failure }),
				0,
				0,
			),
		);
}
