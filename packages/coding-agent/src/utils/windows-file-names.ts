const RESERVED_CHARACTER = /[<>:"|?*]/u;
const DEVICE_STEM = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/iu;

/** Windows opens a device for its name before the first "." or ":", ignoring trailing spaces (`nul .txt`, `CONIN$`). */
function isWindowsDeviceName(name: string): boolean {
	return DEVICE_STEM.test(name.split(/[.:]/u, 1)[0]!.replace(/ +$/u, ""));
}

/**
 * Whether Windows changes or reserves the file or folder name `name`: a trailing "." or space, one of < > : " | ? *,
 * or a device name such as CON or NUL.
 */
export function isWindowsChangedOrReservedName(name: string): boolean {
	return RESERVED_CHARACTER.test(name) || name.endsWith(".") || name.endsWith(" ") || isWindowsDeviceName(name);
}
