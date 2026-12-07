import type { McpToolCallHandler } from "../mcp-servers.ts";
import type { ExtensionAPI } from "./api-types.ts";

/**
 * The extension API as Atomic's own built-in extensions see it: {@link ExtensionAPI} and what only they may call. The
 * package doesn't export it; other extensions see `ExtensionAPI` alone.
 */
export interface BuiltinExtensionAPI extends ExtensionAPI {
	/** The built-in MCP integration answers `callMcpTool()` through the session's connections. */
	serveMcpToolCalls?: (handler: McpToolCallHandler) => () => void;
}
