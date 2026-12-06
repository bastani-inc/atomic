/**
 * `value` as one word for the shell a person pastes a command into on `platform`: bare when that is safe, otherwise
 * quoted so the shell takes it literally. Windows commands are for PowerShell (Windows PowerShell 5.1 and PowerShell 7),
 * where a single-quoted word is literal, `$` and backticks included, and a `'` inside it is doubled. Elsewhere it is a
 * POSIX shell's single-quoted word, literal in every shell, interactive Bash's `!` history expansion included, with a
 * `'` inside it written as `'\''`.
 */
export function quoteShellWord(value: string, platform: NodeJS.Platform = process.platform): string {
	if (platform === "win32") {
		// PowerShell also reads the typographic single quotes U+2018 to U+201B as quote marks; each is doubled the same way.
		// A flag stays bare: PowerShell passes `--grace` to a program as it is. `--%` alone would stop its parsing.
		return /^[\w.\\/:-]+$/u.test(value) && value !== "--%"
			? value
			: `'${value.replace(/['\u2018-\u201b]/gu, "$&$&")}'`;
	}
	return /^[\w./:@=+-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}
