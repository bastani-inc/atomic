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
 * Short bounded wait for a peer that accepted the connection but neither answered `health` nor closed it
 * (such as a bare listener or an older pre-0.9.42 broker that ignores unknown frames). Keeps the client handle
 * open long enough to avoid Windows `ConnectNamedPipe` `ERROR_NO_DATA` without stalling for the full probe timeout.
 */
const LEGACY_HEALTH_FALLBACK_MS = 100;

interface HealthProbeOptions {
  /**
   * When `true`, resolve `true` only after receiving a matching `{ type: "health", requestId, instanceId }` reply.
   * When `false`, still perform the `{ type: "health", requestId }` exchange without closing on connect, and degrade
   * cleanly to `true` if a pre-0.9.42 broker closes after reading the frame or a silent listener stays open past
   * `fallbackGraceMs`.
   */
  readonly requireHealth: boolean;
  readonly fallbackGraceMs?: number;
}

function probeHealth(
  socketPath: string,
  timeoutMs: number,
  options: HealthProbeOptions,
): Promise<boolean> {
  const { requireHealth } = options;
  const fallbackGraceMs = options.fallbackGraceMs ?? LEGACY_HEALTH_FALLBACK_MS;
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const requestId = randomUUID();
    const socket = net.connect(socketPath);
    let settled = false;
    let connected = false;
    let receivedBytes = 0;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (answering: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      socket.off("connect", onConnect);
      socket.off("data", onData);
      socket.off("end", onEnded);
      socket.off("close", onEnded);
      socket.off("error", onError);
      socket.on("error", () => {});
      socket.destroy();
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
          finish(true);
        } else {
          finish(!requireHealth && connected);
        }
      },
      () => finish(!requireHealth && connected),
    );

    const onData = (chunk: Buffer): void => {
      receivedBytes += chunk.length;
      if (receivedBytes > HEALTH_PROBE_MAX_BYTES) {
        finish(!requireHealth && connected);
        return;
      }
      reader(chunk);
    };

    const onConnect = (): void => {
      connected = true;
      try {
        writeMessage(socket, { type: "health", requestId });
      } catch {
        finish(!requireHealth && connected);
        return;
      }
      if (!requireHealth) {
        const remainingMs = Math.max(0, timeoutMs - (performance.now() - startedAt));
        fallbackTimer = setTimeout(() => finish(true), Math.min(remainingMs, fallbackGraceMs));
        fallbackTimer.unref?.();
      }
    };

    const onEnded = (): void => finish(!requireHealth && connected);
    const onError = (): void => finish(!requireHealth && connected);

    socket.on("connect", onConnect);
    socket.on("data", onData);
    socket.on("end", onEnded);
    socket.on("close", onEnded);
    socket.on("error", onError);
    const timeout = setTimeout(() => finish(!requireHealth && connected), timeoutMs);
    timeout.unref?.();
  });
}

/**
 * True when a live broker or listener answers on the Unix socket or Windows named pipe at `socketPath`.
 *
 * Always performs a `{ type: "health", requestId }` exchange instead of bare connect-and-close so Windows
 * `ConnectNamedPipe` sees `ERROR_PIPE_CONNECTED` rather than `ERROR_NO_DATA` on the first pipe instance.
 * Pre-0.9.42 brokers that close upon receiving an unknown `health` frame resolve `true` immediately after
 * accepting, and silent listeners degrade to `true` after a short bounded wait (`LEGACY_HEALTH_FALLBACK_MS`).
 */
export function isSocketAnswering(socketPath: string, timeoutMs: number = SOCKET_PROBE_TIMEOUT_MS): Promise<boolean> {
  return probeHealth(socketPath, timeoutMs, { requireHealth: false });
}

/** Strict health probe: resolves `true` only once the broker answers `{ type: "health", requestId, instanceId }`. */
export function isBrokerHealthAnswering(
  socketPath: string,
  timeoutMs: number = SOCKET_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return probeHealth(socketPath, timeoutMs, { requireHealth: true });
}
