import {
	type McpServerContribution,
	type McpToolCaller,
	type McpToolCallHandler,
	type McpToolCallOptions,
	type McpToolCallResult,
	type McpToolCallTarget,
	mcpNamespace,
	mcpToolCallError,
} from "../mcp-servers.ts";
import type { PackageMcpServerSource } from "./loader-resources.ts";

/**
 * MCP server contributions shared by every extension of one runtime generation.
 * Package-manifest servers come first; extension registrations replace them by name.
 */
export class McpServerRegistry {
	private readonly packageSources = new Set<PackageMcpServerSource>();
	private readonly registrations = new Map<string, McpServerContribution>();
	/** The path of the extension that registered each registration, as the loader knew it; never shown to extensions. */
	private readonly registrants = new WeakMap<McpServerContribution, string>();
	private readonly listeners = new Map<() => void, boolean>();
	private toolCalls: McpToolCallHandler | undefined;

	/**
	 * Lets the built-in MCP integration answer `callTool` through the session's connections; returns a function that
	 * withdraws this handler unless another one replaced it.
	 */
	serveToolCalls(handler: McpToolCallHandler): () => void {
		this.toolCalls = handler;
		return () => {
			if (this.toolCalls === handler) this.toolCalls = undefined;
		};
	}

	/**
	 * Calls `tool` of `server` for `caller`, an extension that may reach only its own servers (see `permits`). The
	 * refusal comes before anything is sent; the handler asks again for the server it is about to call.
	 */
	callTool(
		server: string,
		tool: string,
		args: Record<string, unknown>,
		options: McpToolCallOptions,
		caller: McpToolCaller,
	): Promise<McpToolCallResult> {
		const permit = (target: McpToolCallTarget) => {
			if (!this.permits(server, caller, target)) throw this.notCallable(server, caller);
		};
		if (!this.permits(server, caller, "contribution") && !this.permits(server, caller, "file"))
			return Promise.reject(this.notCallable(server, caller));
		if (!this.toolCalls)
			return Promise.reject(
				mcpToolCallError(
					"McpNotStarted",
					`MCP server "${server}" is not connected: MCP has not started in this session.`,
				),
			);
		return this.toolCalls(server, tool, args, options, permit);
	}

	/**
	 * Whether `caller` may call `server` where the session's server of that name is `target`:
	 * - `contribution`: the namespace's contribution, the first one whose name equals `server` once `-` is `_`, as the
	 *   session connects them, is `server` itself, and the caller registered it or its package declares it;
	 * - `file`: an `mcp.json` entry took the namespace's place, and the first package to declare a server in that
	 *   namespace is the caller's, under the name `server`. A runtime registration never reaches a file entry.
	 * Ownership rests on what the loader recorded, never on objects an extension can change.
	 */
	permits(server: string, caller: McpToolCaller, target: McpToolCallTarget): boolean {
		const namespace = mcpNamespace(server);
		const inNamespace = (contribution: McpServerContribution) => mcpNamespace(contribution.name) === namespace;
		const callerPackage = this.packageRootOf(caller.path);
		const samePackage = (contribution: McpServerContribution) =>
			contribution.origin === "package" &&
			callerPackage !== undefined &&
			contribution.sourceInfo.packageRoot === callerPackage;
		if (target === "file") {
			const declared = this.packageContributions().find(inNamespace);
			return declared !== undefined && declared.name === server && samePackage(declared);
		}
		const current = this.list().find(inNamespace);
		if (!current || current.name !== server) return false;
		return current.origin === "extension" ? this.registrants.get(current) === caller.path : samePackage(current);
	}

	/** The package an extension came from, from the loaders' own records, never from anything an extension holds. */
	private packageRootOf(extensionPath: string): string | undefined {
		for (const source of this.packageSources) {
			const root = source.packageRootOf?.(extensionPath);
			if (root !== undefined) return root;
		}
		return undefined;
	}

	private notCallable(server: string, caller: McpToolCaller): Error {
		return mcpToolCallError(
			"McpServerNotCallable",
			`MCP server "${server}" can't be called by extension "${caller.path}": an extension can call only the MCP servers it registers or its package declares.`,
		);
	}

	/** Resource providers of the loaders whose extensions share this runtime. */
	addPackageSource(source: PackageMcpServerSource): void {
		this.packageSources.add(source);
	}

	/**
	 * Returns the registration it replaced so a rolled-back extension load can restore it. `registrant` is the path of
	 * the registering extension, which the loader passes, so `permits` can tell whose registration it is.
	 */
	register(contribution: McpServerContribution, registrant?: string): McpServerContribution | undefined {
		const clash = this.list().find(
			(server) =>
				server.name !== contribution.name &&
				server.name.replace(/-/g, "_") === contribution.name.replace(/-/g, "_"),
		);
		if (clash) throw new Error(`MCP server "${contribution.name}" conflicts with registered server "${clash.name}"`);
		const previous = this.registrations.get(contribution.name);
		this.registrations.set(contribution.name, contribution);
		if (registrant !== undefined) this.registrants.set(contribution, registrant);
		this.notify();
		return previous;
	}

	restore(name: string, previous: McpServerContribution | undefined): void {
		if (previous) this.registrations.set(name, previous);
		else this.registrations.delete(name);
		this.notify();
	}

	list(): McpServerContribution[] {
		const contributions = new Map(
			this.packageContributions().map((contribution) => [contribution.name, contribution]),
		);
		for (const contribution of this.registrations.values()) contributions.set(contribution.name, contribution);
		return [...contributions.values()];
	}

	/** The servers package manifests declare, first package first, one per name, before any registration replaces one. */
	private packageContributions(): McpServerContribution[] {
		const contributions = new Map<string, McpServerContribution>();
		for (const source of this.packageSources) {
			for (const contribution of source.getMcpServers()) {
				if (!contributions.has(contribution.name)) contributions.set(contribution.name, contribution);
			}
		}
		return [...contributions.values()];
	}

	subscribe(listener: () => void, options: { consumer?: boolean } = {}): () => void {
		this.listeners.set(listener, options.consumer !== false);
		return () => {
			this.listeners.delete(listener);
		};
	}

	hasConsumers(): boolean {
		return [...this.listeners.values()].some((consumer) => consumer);
	}

	private notify(): void {
		for (const listener of [...this.listeners.keys()]) listener();
	}
}
