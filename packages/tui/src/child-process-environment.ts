let environment: () => NodeJS.ProcessEnv = () => process.env;

/**
 * Set how the environment of a program the TUI starts (`fd`, `tmux`) is built. A host that keeps credentials of its
 * own in its environment passes one without them; by default the program gets the host's environment.
 */
export function setChildProcessEnvironment(build: () => NodeJS.ProcessEnv): void {
	environment = build;
}

/** The environment of a program the TUI starts. */
export function childProcessEnvironment(): NodeJS.ProcessEnv {
	return environment();
}
