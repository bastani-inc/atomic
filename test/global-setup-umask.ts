/**
 * Runs the suite with umask 022, as CI does, whatever the developer's shell uses (002 is Ubuntu's default for an
 * account with its own group). Atomic refuses snapshot folders that the other members of their group can write, and
 * many tests make the folders they hand it with a plain mkdir. A test that needs another umask sets it itself. Forks
 * inherit the umask of this process, which starts them.
 */
export default function setup(): void {
	if (process.platform !== "win32") process.umask(0o022);
}
