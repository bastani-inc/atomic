/**
 * Live timers, sockets and processes of this thread, counted with `async_hooks`. `process.getActiveResourcesInfo()`
 * cannot be used for this: it leaves out an unref'd timer or socket, which is what most of Atomic's timers are, so it
 * would report zero for exactly the resources an idle agent must not keep.
 */
import { createHook } from "node:async_hooks";
import { fileURLToPath } from "node:url";

const TRACKED_TYPES: ReadonlySet<string> = new Set([
	"Timeout",
	"TCPWRAP",
	"TCPSERVERWRAP",
	"PIPEWRAP",
	"TLSWRAP",
	"UDPWRAP",
	"PROCESSWRAP",
	"FSEVENTWRAP",
	"SIGNALWRAP",
]);

interface LiveResource {
	readonly type: string;
	readonly origin: string | undefined;
}

const live = new Map<number, LiveResource>();
let recordOrigins = false;
let lastAsyncId = 0;
const hook = createHook({
	init(asyncId, type) {
		lastAsyncId = Math.max(lastAsyncId, asyncId);
		if (TRACKED_TYPES.has(type)) live.set(asyncId, { type, origin: recordOrigins ? creationStack() : undefined });
	},
	destroy(asyncId) {
		live.delete(asyncId);
	},
});

const OWN_FRAMES = [import.meta.url, fileURLToPath(import.meta.url)];

function creationStack(): string {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 40;
	const stack = new Error("created").stack ?? "";
	Error.stackTraceLimit = limit;
	return stack
		.split("\n")
		.slice(1)
		.filter((line) => !line.includes("node:internal/async_hooks") && !OWN_FRAMES.some((own) => line.includes(own)))
		.join("\n");
}

/**
 * Start counting. Resources created before this call are not counted, so take a baseline right after it. With
 * `origins`, each resource also keeps the stack that created it, for {@link describeAsyncResourcesSince}.
 */
export function trackAsyncResources(options: { readonly origins?: boolean } = {}): () => void {
	recordOrigins = options.origins === true;
	hook.enable();
	return () => {
		hook.disable();
		live.clear();
		recordOrigins = false;
	};
}

/** The tracked resources alive now, by async type. */
export function liveAsyncResources(): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const { type } of live.values()) counts[type] = (counts[type] ?? 0) + 1;
	return counts;
}

/** A point in time to compare later resources with: everything created after it has a higher async id. */
export function markAsyncResources(): number {
	return lastAsyncId;
}

/** Each tracked resource alive now, with its creation stack when origins are recorded. */
export function describeLiveAsyncResources(): string {
	return describeAsyncResourcesSince(0);
}

/** Each tracked resource created after `mark` and alive now, with its creation stack when origins are recorded. */
export function describeAsyncResourcesSince(mark: number): string {
	return [...live.entries()]
		.filter(([asyncId]) => asyncId > mark)
		.map(([asyncId, { type, origin }]) =>
			origin === undefined ? `${type} #${asyncId}` : `${type} #${asyncId}\n${origin}`,
		)
		.join("\n\n");
}
