import { APP_NAME } from "../config.js";

const MAX_USER_AGENT_TOKEN_LENGTH = 64;
const USER_AGENT_PRODUCT_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._-";
const USER_AGENT_VERSION_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._+-";
const DEFAULT_USER_AGENT_PRODUCT = "pi";
const DEFAULT_USER_AGENT_VERSION = "0.0.0";

function canonicalizeUserAgentToken(value: unknown, alphabet: string, fallback: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_USER_AGENT_TOKEN_LENGTH) {
		return fallback;
	}
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const idx = alphabet.indexOf(value.charAt(i));
		if (idx < 0) return fallback;
		out += alphabet.charAt(idx);
	}
	return out;
}

export function getPiUserAgent(version: string): string {
	const product = canonicalizeUserAgentToken(APP_NAME, USER_AGENT_PRODUCT_CHARS, DEFAULT_USER_AGENT_PRODUCT);
	const productVersion = canonicalizeUserAgentToken(version, USER_AGENT_VERSION_CHARS, DEFAULT_USER_AGENT_VERSION);
	const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;
	return `${product}/${productVersion} (${process.platform}; ${runtime}; ${process.arch})`;
}
