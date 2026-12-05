import type { McpServerContribution } from "../mcp-servers.ts";
import type { DefaultResourceLoaderInheritanceSnapshot } from "../resource-loader.ts";

/** Package-manifest MCP servers available to this loader's extensions. */
export interface PackageMcpServerSource {
	getMcpServers(): McpServerContribution[];
	/** The root of the package the extension at `extensionPath` came from, as the package manager resolved it. */
	packageRootOf?(extensionPath: string): string | undefined;
	/** The `name` in that package's `package.json`. */
	packageNameOf?(extensionPath: string): string | undefined;
}

export type ResourceLoaderInheritanceSnapshotProvider = () => DefaultResourceLoaderInheritanceSnapshot;
