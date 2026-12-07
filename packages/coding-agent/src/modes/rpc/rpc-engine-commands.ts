import type { EngineOnlyRpcCommandBody, RpcClientApi } from "./rpc-client-api.ts";
import type { RpcResponse } from "./rpc-types.ts";

/** What {@link requestEngineCommand} uses of a client: its own `request` and `data`, which subclasses keep protected. */
interface EngineCommandSender {
	request(command: EngineOnlyRpcCommandBody): Promise<RpcResponse>;
	data<T>(response: RpcResponse): T;
}

/**
 * Sends one of the terminal UI engine's own commands (see `EngineRpcCommand`) and returns its answer's data.
 * `RpcClient`'s public methods don't offer these commands, and the package doesn't export this function: only the
 * engine's runtime sends them.
 */
export async function requestEngineCommand<T>(client: RpcClientApi, command: EngineOnlyRpcCommandBody): Promise<T> {
	const sender = client as unknown as EngineCommandSender;
	return sender.data<T>(await sender.request(command));
}
