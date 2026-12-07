/**
 * `value` as one word for the shell a person pastes a command into on `platform`: bare when that is safe, otherwise
 * quoted so the shell takes it literally. Windows commands are for PowerShell (Windows PowerShell 5.1 and PowerShell 7),
 * where a single-quoted word is literal, `$` and backticks included, and a `'` inside it is doubled. Elsewhere it is a
 * POSIX shell's single-quoted word, literal in every shell, interactive Bash's `!` history expansion included, with a
 * `'` inside it written as `'\''`.
 */
export function quoteShellWord(value: string, platform: NodeJS.Platform = process.platform): string {
	if (platform === "win32") {
		// A flag stays bare: PowerShell passes `--grace` to a program as it is. `--%` alone would stop its parsing.
		return /^[\w.\\/:-]+$/u.test(value) && value !== "--%" ? value : powershellLiteral(value);
	}
	return /^[\w./:@=+-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}

/**
 * `value` as a PowerShell single-quoted string, always quoted: literal, `$` and backticks included. PowerShell reads
 * the typographic single quotes U+2018 to U+201B as quote marks too, so each of them, like `'`, is doubled.
 */
export function powershellLiteral(value: string): string {
	return `'${value.replace(/['\u2018-\u201b]/gu, "$&$&")}'`;
}
