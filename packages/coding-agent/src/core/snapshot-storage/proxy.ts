/**
 * Shared HTTP(S) proxy resolution for snapshot cloud storage clients.
 *
 * Honors explicit `proxyUrl`, then `HTTPS_PROXY`/`https_proxy` or `HTTP_PROXY`/`http_proxy`,
 * while respecting `NO_PROXY`/`no_proxy` bypass rules (matching Atomic's HTTP conventions).
 */

export interface ResolvedProxyConfig {
	readonly url: string;
	readonly host: string;
	readonly port: number;
	readonly username?: string;
	readonly password?: string;
}

function hostMatchesNoProxy(hostname: string, noProxyRaw: string | undefined): boolean {
	if (!noProxyRaw) return false;
	const target = hostname.toLowerCase();
	for (const entry of noProxyRaw.split(",")) {
		const trimmed = entry.trim().toLowerCase();
		if (trimmed === "") continue;
		if (trimmed === "*") return true;
		const pattern = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed;
		const hostOnly = pattern.split(":")[0] ?? pattern;
		if (target === hostOnly || target.endsWith(`.${hostOnly}`)) return true;
	}
	return false;
}

/** Resolves the proxy URL for `targetUrl`, or undefined if direct connection applies. */
export function resolveSnapshotProxy(
	targetUrl: string,
	options: { readonly proxyUrl?: string; readonly env?: NodeJS.ProcessEnv } = {},
): ResolvedProxyConfig | undefined {
	const env = options.env ?? process.env;
	let parsedTarget: URL;
	try {
		parsedTarget = new URL(targetUrl);
	} catch {
		return undefined;
	}
	const explicit = options.proxyUrl?.trim();
	if (explicit === "none" || explicit === "") {
		if (explicit === "none") return undefined;
	}
	let rawProxy = explicit;
	if (!rawProxy) {
		const noProxy = env.NO_PROXY ?? env.no_proxy;
		if (hostMatchesNoProxy(parsedTarget.hostname, noProxy)) return undefined;
		if (parsedTarget.protocol === "https:") {
			rawProxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
		} else {
			rawProxy = env.HTTP_PROXY ?? env.http_proxy;
		}
	}
	if (!rawProxy || rawProxy.trim() === "") return undefined;
	let parsedProxy: URL;
	try {
		parsedProxy = new URL(rawProxy.trim());
	} catch {
		return undefined;
	}
	const defaultPort = parsedProxy.protocol === "https:" ? 443 : 80;
	const port = parsedProxy.port ? Number(parsedProxy.port) : defaultPort;
	return {
		url: parsedProxy.toString(),
		host: `${parsedProxy.protocol}//${parsedProxy.hostname}`,
		port,
		...(parsedProxy.username ? { username: decodeURIComponent(parsedProxy.username) } : {}),
		...(parsedProxy.password ? { password: decodeURIComponent(parsedProxy.password) } : {}),
	};
}
