import type {
	McpServerContribution,
	McpToolCallHandler,
	McpToolCallOptions,
	McpToolCallResult,
} from "../mcp-servers.ts";
import type { PackageMcpServerSource } from "./loader-resources.ts";

/**
 * MCP server contributions shared by every extension of one runtime generation.
 * Package-manifest servers come first; extension registrations replace them by name.
 */
export class McpServerRegistry {
	private readonly packageSources = new Set<PackageMcpServerSource>();
	private readonly registrations = new Map<string, McpServerContribution>();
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

	callTool(
		server: string,
		tool: string,
		args: Record<string, unknown>,
		options: McpToolCallOptions,
	): Promise<McpToolCallResult> {
		if (!this.toolCalls)
			return Promise.reject(
				new Error(`MCP server "${server}" is not connected: MCP has not started in this session.`),
			);
		return this.toolCalls(server, tool, args, options);
	}

	/** Resource providers of the loaders whose extensions share this runtime. */
	addPackageSource(source: PackageMcpServerSource): void {
		this.packageSources.add(source);
	}

	/** Returns the registration it replaced so a rolled-back extension load can restore it. */
	register(contribution: McpServerContribution): McpServerContribution | undefined {
		const clash = this.list().find(
			(server) =>
				server.name !== contribution.name &&
				server.name.replace(/-/g, "_") === contribution.name.replace(/-/g, "_"),
		);
		if (clash) throw new Error(`MCP server "${contribution.name}" conflicts with registered server "${clash.name}"`);
		const previous = this.registrations.get(contribution.name);
		this.registrations.set(contribution.name, contribution);
		this.notify();
		return previous;
	}

	restore(name: string, previous: McpServerContribution | undefined): void {
		if (previous) this.registrations.set(name, previous);
		else this.registrations.delete(name);
		this.notify();
	}

	list(): McpServerContribution[] {
		const contributions = new Map<string, McpServerContribution>();
		for (const source of this.packageSources) {
			for (const contribution of source.getMcpServers()) {
				if (!contributions.has(contribution.name)) contributions.set(contribution.name, contribution);
			}
		}
		for (const contribution of this.registrations.values()) contributions.set(contribution.name, contribution);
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
