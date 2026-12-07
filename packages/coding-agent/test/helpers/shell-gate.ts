import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A shell command that runs until its test opens the gate. A command without a terminal reads the end of its input as
 * it starts, so a test holds one open with a gate file, not with `read`.
 */
export interface ShellGate {
	/** Waits for the gate, then runs what the gate was made with. */
	readonly command: string;
	/** Lets the command go on. Opening it twice changes nothing. */
	open(): void;
}

let gates: string | undefined;

/** A gate for a bash or PowerShell command that runs `then` once the test opens it. */
export function shellGate(shell: "bash" | "powershell", then = ""): ShellGate {
	gates ??= mkdtempSync(join(tmpdir(), "atomic-shell-gates-"));
	const gate = join(gates, crypto.randomUUID());
	const wait =
		shell === "powershell"
			? `while (-not (Test-Path -LiteralPath '${gate.replaceAll("'", "''")}')) { Start-Sleep -Milliseconds 50 }`
			: `until [ -e '${gate.replaceAll("\\", "/").replaceAll("'", "'\\''")}' ]; do sleep 0.05; done`;
	return {
		command: then ? `${wait}; ${then}` : wait,
		open: () => writeFileSync(gate, ""),
	};
}
