/**
 * Optional lazy-loaded cloud auth SDKs and proxy-aware HTTP fetch helper for snapshot storage.
 *
 * The credential-file / SAS / presigned / env-key hot path uses plain HTTP + native `node:crypto`
 * signing and requires ZERO cloud SDK packages to be installed.
 *
 * Ambient cloud identity chains (Azure DefaultAzureCredential, AWS profiles/SSO/IRSA/IMDS, and
 * Google ADC) lazily load their optional auth package from node_modules or `<agentDir>/npm`
 * (installed with `atomic install npm:<pkg>@<version>`), matching `@bastani/atomic-storage-postgres`.
 */

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { SNAPSHOT_CLOUD_STORAGE_DOCS_URL, SnapshotStoreError } from "./errors.js";
import type { ResolvedProxyConfig } from "./proxy.js";

export type OptionalCloudAuthKind = "azure" | "aws" | "gcp";

export const OPTIONAL_CLOUD_AUTH_PACKAGES: Readonly<
	Record<OptionalCloudAuthKind, { readonly name: string; readonly version: string }>
> = Object.freeze({
	azure: { name: "@azure/identity", version: "4.14.1" },
	aws: { name: "@aws-sdk/credential-providers", version: "3.1184.0" },
	gcp: { name: "google-auth-library", version: "11.3.4" },
});

function isModuleNotFound(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return (
		code === "ERR_MODULE_NOT_FOUND" ||
		code === "MODULE_NOT_FOUND" ||
		(code === undefined && error instanceof Error && /^Could not resolve\b/u.test(error.message))
	);
}

/** Resolves default user-package search paths (`<agentDir>/npm`) where `atomic install` places optional packages. */
export function defaultOptionalSdkSearchPaths(
	options?: { readonly agentDir?: string; readonly sdkSearchPaths?: readonly string[] },
	env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
	if (options?.sdkSearchPaths !== undefined) return options.sdkSearchPaths;
	const agentDir =
		options?.agentDir?.trim() ||
		env.ATOMIC_CODING_AGENT_DIR?.trim() ||
		env.PI_CODING_AGENT_DIR?.trim() ||
		join(homedir(), ".atomic", "agent");
	return [join(agentDir, "npm")];
}

/**
 * Lazily imports an optional cloud auth SDK without making it a hard dependency of `@bastani/atomic`.
 * Searches standard module resolution first, then `searchPaths` (`<agentDir>/npm`).
 * Throws `SnapshotStoreError("credentials-missing")` naming the exact `atomic install npm:<pkg>@<version>` command.
 */
export async function loadOptionalCloudAuthPackage<T = Record<string, unknown>>(
	cloud: OptionalCloudAuthKind,
	storageUrl: string,
	searchPaths: readonly string[],
): Promise<T> {
	const spec = OPTIONAL_CLOUD_AUTH_PACKAGES[cloud];
	try {
		return (await import(spec.name)) as T;
	} catch (error) {
		let failure: unknown = error;
		if (isModuleNotFound(error)) {
			for (const prefix of searchPaths) {
				try {
					return createRequire(join(prefix, "package.json"))(spec.name) as T;
				} catch (fallback) {
					if (!isModuleNotFound(fallback)) {
						failure = fallback;
						break;
					}
				}
			}
		}
		const detail =
			(failure as NodeJS.ErrnoException | undefined)?.code ??
			(failure instanceof Error ? failure.message : String(failure));
		throw new SnapshotStoreError({
			code: "credentials-missing",
			storageUrl,
			summary: `Ambient ${cloud.toUpperCase()} credential chain requires the optional package ${spec.name} (${detail})`,
			hint:
				`Install it with \`atomic install npm:${spec.name}@${spec.version}\` ` +
				`(or \`npm install ${spec.name}@${spec.version}\` in an SDK project), ` +
				`or supply a host credential file (ATOMIC_SNAPSHOTS_CREDENTIAL_FILE). See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
			retryable: false,
			cause: failure,
		});
	}
}

const dispatcherCache = new Map<string, Promise<unknown>>();
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

async function getHttpDispatcher(proxyUrl: string | undefined, idleTimeoutMs: number): Promise<unknown> {
	const timeout = Math.max(1, idleTimeoutMs);
	const key = `${proxyUrl ?? "direct"}|${timeout}`;
	let pending = dispatcherCache.get(key);
	if (pending === undefined) {
		const connectTimeout = Math.min(15_000, timeout);
		pending = import("undici")
			.then((undici) =>
				proxyUrl !== undefined
					? new undici.ProxyAgent({
							uri: proxyUrl,
							connectTimeout,
							headersTimeout: timeout,
							bodyTimeout: timeout,
							keepAliveTimeout: Math.min(10_000, timeout),
						})
					: new undici.Agent({
							connectTimeout,
							headersTimeout: timeout,
							bodyTimeout: timeout,
							keepAliveTimeout: Math.min(10_000, timeout),
						}),
			)
			.catch((error) => {
				dispatcherCache.delete(key);
				throw error;
			});
		dispatcherCache.set(key, pending);
	}
	return pending;
}

/**
 * Executes an HTTP request with per-request idle/stall timeouts (`headersTimeout` / `bodyTimeout`)
 * and optional `undici.ProxyAgent` forwarding (supporting HTTP_PROXY / HTTPS_PROXY / NO_PROXY and
 * `options.proxyUrl`) without pulling in any cloud SDK (P1, M6).
 */
export async function snapshotHttpFetch(
	url: string,
	init: RequestInit,
	proxy?: ResolvedProxyConfig,
	idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
): Promise<Response> {
	const [undici, dispatcher] = await Promise.all([import("undici"), getHttpDispatcher(proxy?.url, idleTimeoutMs)]);
	const res = await undici.fetch(url, { ...(init as Record<string, unknown>), dispatcher } as never);
	return res as unknown as Response;
}

/** Streams a Web `ReadableStream<Uint8Array>` to verify exact byte length + SHA-256 without heap buffering. */
export async function verifyWebStreamSha256(
	body: ReadableStream<Uint8Array> | null,
	expectedSize: number,
	expectedSha256: string,
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
	const hash = createHash("sha256");
	let bytes = 0;
	if (body !== null) {
		const reader = body.getReader();
		try {
			for (;;) {
				signal?.throwIfAborted();
				const { done, value } = await reader.read();
				if (done) break;
				if (value !== undefined && value.byteLength > 0) {
					hash.update(value);
					bytes += value.byteLength;
				}
			}
		} finally {
			reader.releaseLock();
		}
	}
	if (bytes !== expectedSize) {
		return { ok: false, reason: `streaming read-back size mismatch (stored ${bytes}, expected ${expectedSize})` };
	}
	const actualSha = hash.digest("hex");
	if (actualSha !== expectedSha256) {
		return {
			ok: false,
			reason: `streaming read-back SHA-256 mismatch for "${key}" on ${storageUrl} (stored ${actualSha}, expected ${expectedSha256})`,
		};
	}
	return { ok: true };
}
