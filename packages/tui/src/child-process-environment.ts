/** Where a host keeps how the environment of a program the TUI starts is built: no import, so any TUI version reads it. */
const HOST_BUILDER = Symbol.for("atomic.childProcessEnvironment");

/**
 * The environment of a program the TUI starts (`fd`, `tmux`): the one its host builds, when the host keeps a builder
 * at `HOST_BUILDER` on `globalThis` (Atomic does, to leave its own credentials out), else the host's own.
 */
export function childProcessEnvironment(): NodeJS.ProcessEnv {
	const build = (globalThis as Record<symbol, unknown>)[HOST_BUILDER];
	return typeof build === "function" ? (build as () => NodeJS.ProcessEnv)() : process.env;
}
