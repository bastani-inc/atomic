import type { McpServerContribution } from "../mcp-servers.ts";
import type { DefaultResourceLoaderInheritanceSnapshot } from "../resource-loader.ts";
import type { SourceScope } from "../source-info.ts";

/** Package-manifest MCP servers available to this loader's extensions. */
export interface PackageMcpServerSource {
	getMcpServers(): McpServerContribution[];
	/** The root of the package the extension at `extensionPath` came from, as the package manager resolved it. */
	packageRootOf?(extensionPath: string): string | undefined;
	/**
	 * The `packages` entry that installed that package, exactly as the settings file lists it, and whether the user's
	 * or the project's settings list it.
	 */
	packageInstallOf?(extensionPath: string): { source: string; scope: SourceScope } | undefined;
}

export type ResourceLoaderInheritanceSnapshotProvider = () => DefaultResourceLoaderInheritanceSnapshot;
