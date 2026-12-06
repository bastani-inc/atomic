/**
 * Compile-time contract: the commands only the terminal UI's engine sends to its RPC process are not part of the public
 * RPC protocol. `RpcCommand` and `RpcClient`'s typed methods don't offer them, and the package root doesn't export the
 * engine's superset of the protocol. `npm run typecheck` compiles this file.
 */
import type * as atomic from "../../src/index.ts";
import type { RpcCommand } from "../../src/index.ts";

type PublicCommandType = RpcCommand["type"];

export const getState: PublicCommandType = "get_state";
// @ts-expect-error engine-only: steps out of the session's worktree for its last save
export const leave: PublicCommandType = "leave_worktree_folder";
// @ts-expect-error engine-only: steps back into the session's worktree after that save
export const back: PublicCommandType = "return_to_worktree_folder";

// @ts-expect-error the engine's superset of the protocol stays internal
export type Engine = atomic.EngineRpcCommand;
// @ts-expect-error the engine's superset of the responses stays internal
export type EngineResponse = atomic.EngineRpcResponse;
// @ts-expect-error the engine's command body stays internal
export type EngineBody = atomic.EngineRpcCommandBody;

declare const client: atomic.RpcClient;
// @ts-expect-error the public client doesn't send the engine's own commands
export const leaveCall = client.requestInternal({ type: "leave_worktree_folder" });
// @ts-expect-error the public client doesn't send the engine's own commands
export const backCall = client.requestInternal({ type: "return_to_worktree_folder", detached: true });

type AnsweredCommand = Extract<atomic.RpcResponse, { success: true }>["command"];
export const getStateAnswer: AnsweredCommand = "get_state";
// @ts-expect-error no public success response answers the engine's own commands
export const leaveAnswer: AnsweredCommand = "leave_worktree_folder";
// @ts-expect-error no public success response answers the engine's own commands
export const backAnswer: AnsweredCommand = "return_to_worktree_folder";
