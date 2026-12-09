import { randomUUID } from "node:crypto";
import net from "node:net";
import { createMessageReader, writeMessage } from "./framing.js";

export const SOCKET_PROBE_TIMEOUT_MS = 1000;
/**
 * Maximum bytes accepted from a health probe reply. A valid `{ type: "health", requestId, instanceId }` frame is
 * ~100 bytes; capping the probe reader prevents a non-Intercom listener from buffering arbitrary data.
 */
const HEALTH_PROBE_MAX_BYTES = 4096;
/**
 * On Windows, a zero-byte transport probe that disconnects synchronously on `connect` can race a newly binding
 * server between libuv's `uv_pipe_bind2` (1 pipe instance) and `uv__pipe_listen` `i = 0`, causing `ConnectNamedPipe`
 * to return `ERROR_NO_DATA` and close the only pipe instance before `i = 1` allocates the rest. Keeping the probe
 * handle open briefly before half-closing lets `ConnectNamedPipe` see `ERROR_PIPE_CONNECTED` without writing bytes
 * into a bare listener's unread buffer.
 */
const WINDOWS_TRANSPORT_PROBE_SETTLE_MS = 25;

/** True when something accepts a connection on the Unix socket or Windows named pipe at `socketPath`. */
export function isSocketAnswering(socketPath: string, timeoutMs: number = SOCKET_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const socket = net.connect(socketPath);
    let settled = false;
    let connected = false;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (isConnected: boolean, graceful = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("end", onPeerEnded);
      socket.off("close", onPeerEnded);
      socket.on("error", () => {});
      if (graceful) {
        socket.end();
        socket.unref();
      } else {
        socket.destroy();
      }
      resolve(isConnected);
    };
    const onPeerEnded = () => {
      finish(true);
    };
    const onConnect = () => {
      connected = true;
      if (process.platform !== "win32") {
        finish(true, true);
        return;
      }
      socket.once("end", onPeerEnded);
      socket.once("close", onPeerEnded);
      const remainingMs = Math.max(0, timeoutMs - (performance.now() - startedAt));
      settleTimer = setTimeout(() => finish(true, true), Math.min(remainingMs, WINDOWS_TRANSPORT_PROBE_SETTLE_MS));
      settleTimer.unref?.();
    };
    const onError = () => {
      finish(connected);
    };
    socket.on("connect", onConnect);
    socket.on("error", onError);
    const timeout = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    timeout.unref?.();
  });
}

/**
 * Probe broker readiness with a `{ type: "health", requestId }` exchange instead of bare connect-and-destroy.
 * Keeping the client handle open until the broker answers `{ type: "health", requestId, instanceId }` ensures
 * Windows `ConnectNamedPipe` sees `ERROR_PIPE_CONNECTED` rather than `ERROR_NO_DATA` and proves the broker has
 * finished `listen()` and is actively handling frames.
 */
export function isBrokerHealthAnswering(
  socketPath: string,
  timeoutMs: number = SOCKET_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    const requestId = randomUUID();
    const socket = net.connect(socketPath);
    let settled = false;
    let receivedBytes = 0;

    const finish = (answering: boolean, graceful = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.off("connect", onConnect);
      socket.off("data", onData);
      socket.off("end", onEnded);
      socket.off("close", onEnded);
      socket.off("error", onError);
      socket.on("error", () => {});
      if (graceful) {
        socket.end();
        socket.unref();
      } else {
        socket.destroy();
      }
      resolve(answering);
    };

    const reader = createMessageReader(
      (message) => {
        if (
          typeof message === "object" &&
          message !== null &&
          !Array.isArray(message) &&
          message.type === "health" &&
          message.requestId === requestId &&
          typeof message.instanceId === "string" &&
          message.instanceId.length > 0
        ) {
          finish(true, true);
        } else {
          finish(false);
        }
      },
      () => finish(false),
    );

    const onData = (chunk: Buffer): void => {
      receivedBytes += chunk.length;
      if (receivedBytes > HEALTH_PROBE_MAX_BYTES) {
        finish(false);
        return;
      }
      reader(chunk);
    };

    const onConnect = (): void => {
      try {
        writeMessage(socket, { type: "health", requestId });
      } catch {
        finish(false);
      }
    };

    const onEnded = (): void => finish(false);
    const onError = (): void => finish(false);

    socket.on("connect", onConnect);
    socket.on("data", onData);
    socket.on("end", onEnded);
    socket.on("close", onEnded);
    socket.on("error", onError);
    const timeout = setTimeout(() => finish(false), timeoutMs);
    timeout.unref?.();
  });
}
