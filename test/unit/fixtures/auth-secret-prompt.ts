import { createProcessLoginTerminal } from "../../../packages/coding-agent/src/cli/auth-terminal.js";

const rawModeSwitchDelayMs = Number(process.env.RAW_MODE_SWITCH_DELAY_MS ?? "0");
const setRawMode = process.stdin.setRawMode.bind(process.stdin);
process.stdin.setRawMode = (mode: boolean) => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, rawModeSwitchDelayMs);
	return setRawMode(mode);
};

const secret = await createProcessLoginTerminal(() => process.exit(130)).secret(
	"API key: ",
	new AbortController().signal,
);
process.stdout.write(`READ ${secret.length}\n`);
process.exit(0);
