/**
 * Compile-time contract: extensions see `callMcpTool` on `ExtensionAPI`, but not `serveMcpToolCalls`, which only
 * Atomic's built-in MCP integration calls, and the package root doesn't export the built-ins' API type.
 * `npm run typecheck` compiles this file.
 */
import type * as atomic from "../../src/index.ts";
import type { ExtensionAPI } from "../../src/index.ts";

export type CallMcpTool = ExtensionAPI["callMcpTool"];
// @ts-expect-error only the built-in MCP integration serves extensions' MCP tool calls
export type ServeMcpToolCalls = ExtensionAPI["serveMcpToolCalls"];
// @ts-expect-error the built-in extensions' API type stays internal
export type Builtin = atomic.BuiltinExtensionAPI;
