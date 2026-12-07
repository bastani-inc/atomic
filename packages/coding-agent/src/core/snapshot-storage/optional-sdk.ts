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
import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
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

const NO_CREDENTIALS_LABEL: Readonly<Record<OptionalCloudAuthKind, string>> = {
	azure: "Azure",
	aws: "AWS",
	gcp: "Google Cloud",
};

/** What to do when neither credentials in the environment nor the cloud's sign-in package are available. */
const NO_CREDENTIALS_FIX: Readonly<Record<OptionalCloudAuthKind, (install: string) => string>> = {
	aws: (install) =>
		`Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or, to use AWS profiles, SSO, or instance and pod roles, install ${install}.`,
	azure: (install) =>
		`Set AZURE_STORAGE_CONNECTION_STRING (for example for Azurite), or, to use \`az login\`, a managed identity, or a service principal, install ${install}.`,
	gcp: (install) =>
		`For a local emulator, set STORAGE_EMULATOR_HOST; to use \`gcloud\` sign-in, a service account, or GOOGLE_APPLICATION_CREDENTIALS, install ${install}.`,
};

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
		const install = `\`atomic install npm:${spec.name}@${spec.version}\` (or \`npm install ${spec.name}@${spec.version}\` in an SDK project)`;
		const notInstalled = isModuleNotFound(failure);
		throw new SnapshotStoreError({
			code: "credentials-missing",
			storageUrl,
			summary: notInstalled
				? `No ${NO_CREDENTIALS_LABEL[cloud]} credentials found for ${storageUrl}`
				: `The ${NO_CREDENTIALS_LABEL[cloud]} sign-in package ${spec.name} is installed but failed to load (${detail})`,
			hint: notInstalled
				? `${NO_CREDENTIALS_FIX[cloud](install)} A host can also supply a credential file (ATOMIC_SNAPSHOTS_CREDENTIAL_FILE). See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`
				: `Reinstall it with ${install}. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
			retryable: false,
			cause: failure,
		});
	}
}

const dispatcherCache = new Map<string, Promise<unknown>>();
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

async function getHttpDispatcher(proxyUrl: string | undefined, idleTimeoutMs: number): Promise<unknown> {
	const timeout = Math.max(1, idleTimeoutMs);
	const key = `${proxyUrl ?? "direct"}|${timeout}`;
	let pending = dispatcherCache.get(key);
	if (pending === undefined) {
		const connectTimeout = Math.min(15_000, timeout);
		const idleTimeouts = {
			headersTimeout: timeout,
			bodyTimeout: timeout,
			keepAliveTimeout: Math.min(10_000, timeout),
		};
		pending = import("undici")
			.then((undici) => {
				if (proxyUrl === undefined) return new undici.Agent({ connectTimeout, ...idleTimeouts });
				// ProxyAgent builds its plain-HTTP forwarding and CONNECT clients with only `connect`, so without these
				// factories a stalled transfer through a proxy waits for undici's 300 s defaults instead of `idleTimeoutMs`.
				const withIdleTimeouts = (origin: string | URL, opts: object) =>
					new undici.Pool(origin, { ...opts, ...idleTimeouts });
				return new undici.ProxyAgent({
					uri: proxyUrl,
					connectTimeout,
					...idleTimeouts,
					factory: withIdleTimeouts,
					clientFactory: withIdleTimeouts,
				});
			})
			.catch((error) => {
				dispatcherCache.delete(key);
				throw error;
			});
		dispatcherCache.set(key, pending);
	}
	return pending;
}

/** Error code of {@link SnapshotIdleTimeoutError}. */
export const SNAPSHOT_IDLE_TIMEOUT_CODE = "ERR_SNAPSHOT_STORAGE_IDLE_TIMEOUT";

/** A snapshot storage request sent and received no bytes for `idleTimeoutMs`. */
export class SnapshotIdleTimeoutError extends Error {
	readonly code = SNAPSHOT_IDLE_TIMEOUT_CODE;
	readonly idleTimeoutMs: number;

	constructor(idleTimeoutMs: number) {
		super(`No data sent or received for ${formatDurationText(idleTimeoutMs)}`);
		this.name = "SnapshotIdleTimeoutError";
		this.idleTimeoutMs = idleTimeoutMs;
	}
}

const REQUEST_BODY_CHUNK_BYTES = 64 * 1024;
/** Statuses whose responses carry no body; `new Response()` refuses a body for them. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * Re-arms a timer on every chunk the transport pulls from the request body, so the idle clock runs only while the
 * server is not taking bytes. Byte bodies keep their length so they are not sent chunked. Other body types pass
 * through unchanged.
 */
function watchRequestBody(
	body: unknown,
	onProgress: () => void,
): { readonly stream: ReadableStream<Uint8Array>; readonly length?: number } | undefined {
	const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
	if (bytes instanceof Uint8Array) {
		let offset = 0;
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					onProgress();
					if (offset >= bytes.byteLength) {
						controller.close();
						return;
					}
					controller.enqueue(bytes.subarray(offset, offset + REQUEST_BODY_CHUNK_BYTES));
					offset += REQUEST_BODY_CHUNK_BYTES;
				},
			},
			{ highWaterMark: 0 },
		);
		return { stream, length: bytes.byteLength };
	}
	if (bytes instanceof ReadableStream) {
		const reader = (bytes as ReadableStream<Uint8Array>).getReader();
		const stream = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					onProgress();
					const { done, value } = await reader.read();
					if (done) controller.close();
					else controller.enqueue(value);
				},
				cancel: (reason) => reader.cancel(reason),
			},
			{ highWaterMark: 0 },
		);
		return { stream };
	}
	return undefined;
}

/**
 * Executes one HTTP attempt with an idle limit that holds on every runtime and connection path: the attempt is
 * aborted with {@link SnapshotIdleTimeoutError} when `idleTimeoutMs` passes while it waits on the network and no
 * bytes move. The clock restarts on every request-body chunk the transport takes and every response-body chunk
 * that arrives; it is stopped while the caller is not reading the response body. Bun's `fetch` ignores undici
 * dispatchers, so Bun gets the resolved proxy as its `proxy` option, or `false` for a direct connection so it does
 * not apply proxy variables of its own. Supports HTTP_PROXY / HTTPS_PROXY / NO_PROXY and `options.proxyUrl` through
 * `resolveSnapshotProxy`, without pulling in any cloud SDK.
 */
export async function snapshotHttpFetch(
	url: string,
	init: RequestInit,
	proxy?: ResolvedProxyConfig,
	idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
): Promise<Response> {
	const [undici, dispatcher] = await Promise.all([import("undici"), getHttpDispatcher(proxy?.url, idleTimeoutMs)]);
	const limitMs = Math.max(1, idleTimeoutMs);
	const controller = new AbortController();
	let idleError: SnapshotIdleTimeoutError | undefined;
	let timer: LongTimeout | undefined;
	let deadline = 0;
	const onDeadline = () => {
		const remaining = deadline - performance.now();
		if (remaining > 0) {
			timer = setLongTimeout(onDeadline, remaining);
			return;
		}
		timer = undefined;
		idleError = new SnapshotIdleTimeoutError(idleTimeoutMs);
		controller.abort(idleError);
	};
	const disarm = () => {
		timer?.clear();
		timer = undefined;
	};
	const arm = () => {
		deadline = performance.now() + limitMs;
		timer ??= setLongTimeout(onDeadline, limitMs);
	};
	const parent = init.signal ?? undefined;
	const onParentAbort = () => controller.abort(parent?.reason);
	const release = () => {
		disarm();
		parent?.removeEventListener("abort", onParentAbort);
	};
	if (parent?.aborted) onParentAbort();
	else parent?.addEventListener("abort", onParentAbort, { once: true });

	const body = watchRequestBody(init.body, arm);
	const headers = new Headers(init.headers);
	if (body?.length !== undefined && !headers.has("content-length")) headers.set("content-length", String(body.length));
	const fetchInit: Record<string, unknown> = {
		...(init as Record<string, unknown>),
		headers,
		signal: controller.signal,
		dispatcher,
		...(body !== undefined ? { body: body.stream, duplex: "half" } : {}),
		...(process.versions.bun !== undefined ? { proxy: proxy?.url ?? false } : {}),
	};
	arm();
	let res: Response;
	try {
		res = (await undici.fetch(url, fetchInit as never)) as unknown as Response;
	} catch (error) {
		release();
		throw idleError ?? error;
	}
	disarm();
	if (res.body === null || NULL_BODY_STATUSES.has(res.status)) {
		release();
		return res;
	}
	const reader = res.body.getReader();
	const watched = new ReadableStream<Uint8Array>(
		{
			async pull(stream) {
				arm();
				try {
					const { done, value } = await reader.read();
					disarm();
					if (done) {
						release();
						stream.close();
					} else {
						stream.enqueue(value);
					}
				} catch (error) {
					release();
					throw idleError ?? error;
				}
			},
			cancel(reason) {
				release();
				return reader.cancel(reason);
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(watched, { status: res.status, statusText: res.statusText, headers: res.headers });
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
