import { randomBytes } from "node:crypto";

/**
 * #5999 durable wake queue: what a broker writes to `broker.pid`. Every reader of every version trims the file to the
 * pid. The broker's start identity follows the pid as whitespace that trimming removes (a space for each 0 bit, a tab
 * for each 1), so the file still names the pid alone for those readers, and any broker that writes the file again, of
 * whatever version, replaces the identity with its own or with none.
 */
const IDENTITY_BITS = 64;
const IDENTITY_TRAILER = new RegExp(`^[ \\t]{${IDENTITY_BITS}}$`);

/** A new start identity: 64 random bits, as 16 hexadecimal digits. */
export function newStartIdentity(): string {
	return randomBytes(IDENTITY_BITS / 8).toString("hex");
}

/** The `broker.pid` content that names `pid` and carries `identity`. */
export function pidPublication(pid: number, identity: string): string {
	const bits = BigInt(`0x${identity}`).toString(2).padStart(IDENTITY_BITS, "0");
	return `${pid}\n${bits.replaceAll("0", " ").replaceAll("1", "\t")}`;
}

/**
 * What `broker.pid` names: its pid as every reader takes it (trimmed), and the identity its writer started with, when
 * its writer recorded one.
 */
export function readPidPublication(content: string): { readonly pid: string; readonly identity?: string } {
	const pid = content.trim();
	const newline = content.indexOf("\n");
	if (newline === -1 || content.slice(0, newline) !== pid) return { pid };
	const trailer = content.slice(newline + 1);
	if (!IDENTITY_TRAILER.test(trailer)) return { pid };
	const bits = trailer.replaceAll(" ", "0").replaceAll("\t", "1");
	return { pid, identity: BigInt(`0b${bits}`).toString(16).padStart(IDENTITY_BITS / 4, "0") };
}
