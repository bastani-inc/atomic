import {
	type McpServerContribution,
	type McpToolCaller,
	type McpToolCallHandler,
	type McpToolCallOptions,
	type McpToolCallResult,
	type McpToolCallTarget,
	mcpToolCallError,
} from "../mcp-servers.ts";
import type { SourceScope } from "../source-info.ts";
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
	 * Calls `tool` of `server` for `caller` (see `refusal`). A name another extension or package holds is refused before
	 * anything is sent; the handler asks again for the exact server it is about to call.
	 */
	callTool(
		server: string,
		tool: string,
		args: Record<string, unknown>,
		options: McpToolCallOptions,
		caller: McpToolCaller,
	): Promise<McpToolCallResult> {
		const contribution = this.list().find((candidate) => candidate.name === server);
		if (contribution && !this.owns(contribution, caller)) return Promise.reject(this.notCallable(server, caller));
		if (!this.toolCalls)
			return Promise.reject(
				mcpToolCallError(
					"McpNotStarted",
					`MCP server "${server}" is not connected: MCP has not started in this session.`,
				),
			);
		const permit = (target: McpToolCallTarget) => {
			const refused = this.refusal(server, caller, target, this.packageInstallOf(caller.path));
			if (refused) throw refused;
		};
		return this.toolCalls(server, tool, args, options, permit);
	}

	/**
	 * Why `caller` may not call `server` when the session's server of that name is `target`, or undefined when it may:
	 * - a contribution: only the one named exactly `server`, which the caller registered or its package declares;
	 * - an `mcp.json` entry: it holds the user's own configuration and credentials, so only an entry of the global
	 *   `mcp.json` may be called, and only by a package the user's own settings install, from the very `packages` entry
	 *   that file's `extensionAccess` names for that server. A package's `package.json` name is never enough: any
	 *   package can claim one.
	 * Ownership rests on what the loader recorded, never on objects an extension can change.
	 */
	refusal(
		server: string,
		caller: McpToolCaller,
		target: McpToolCallTarget,
		install: { source: string; scope: SourceScope } | undefined,
	): Error | undefined {
		if (target.kind === "file") {
			if (target.scope === "global" && install?.scope === "user" && target.grantedTo.includes(install.source))
				return undefined;
			const grant =
				target.scope !== "global"
					? "No extension can be given access to a server the project's mcp.json defines."
					: install?.scope !== "user"
						? "Only an extension from a package your user settings install can be given access to it."
						: `To let the package your user settings install as ${JSON.stringify(install.source)} call it, add "extensionAccess": { ${JSON.stringify(install.source)}: [${JSON.stringify(target.name)}] } to your global mcp.json.`;
			return mcpToolCallError(
				"McpServerNotGranted",
				`MCP server "${server}" comes from ${target.scope === "global" ? "your global" : "the project's"} mcp.json, so extension "${caller.path}" can't call it. ${grant}`,
			);
		}
		const contribution = this.list().find((candidate) => candidate.name === server);
		return target.name === server && contribution && this.owns(contribution, caller)
			? undefined
			: this.notCallable(server, caller);
	}

	private owns(contribution: McpServerContribution, caller: McpToolCaller): boolean {
		if (contribution.origin === "extension") return this.registrants.get(contribution) === caller.path;
		const callerPackage = this.packageRootOf(caller.path);
		return callerPackage !== undefined && contribution.sourceInfo.packageRoot === callerPackage;
	}

	/** The settings `packages` entry that installed the package an extension came from, and the settings' scope. */
	private packageInstallOf(extensionPath: string): { source: string; scope: SourceScope } | undefined {
		for (const source of this.packageSources) {
			const install = source.packageInstallOf?.(extensionPath);
			if (install !== undefined) return install;
		}
		return undefined;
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
	 * the registering extension, which the loader passes, so `refusal` can tell whose registration it is.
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
