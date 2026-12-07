import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import type { IntercomClient } from "./broker/client.js";
import type { ComposeResult } from "./ui/compose.ts";
import { ComposeOverlay } from "./ui/compose.ts";
import { SessionListOverlay } from "./ui/session-list.ts";
import type { SessionInfo } from "./types.js";
import { duplicateSessionNames, formatSessionLabel, getErrorMessage } from "./intercom-utils.js";

interface OverlayDeps {
  runtimeGeneration(): number;
  getLiveContext(ctx?: ExtensionContext | null, generation?: number): ExtensionContext | null;
  notifyIfLive(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error", generation?: number): void;
  /** #6980: `signal` (the session's lifetime) ends the overlay's wait for the connection at once. */
  ensureConnected(reason: "overlay", signal?: AbortSignal): Promise<IntercomClient>;
  syncPresenceIdentity(sessionId: string): void;
}

export function registerIntercomOverlay(atomic: ExtensionAPI, deps: OverlayDeps): void {
  async function openIntercomOverlay(ctx: ExtensionContext): Promise<void> {
    const overlayGeneration = deps.runtimeGeneration();
    const liveContext = deps.getLiveContext(ctx, overlayGeneration);
    if (!liveContext?.hasUI) return;

    let overlayClient: IntercomClient;
    try {
      overlayClient = await deps.ensureConnected("overlay", ctx.sessionSignal);
    } catch (error) {
      deps.notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }
    if (!deps.getLiveContext(ctx, overlayGeneration)) return;

    deps.syncPresenceIdentity(ctx.sessionManager.getSessionId());

	let currentSession: SessionInfo;
	let sessions: SessionInfo[];
	let duplicates: Set<string>;
	try {
		const mySessionId = overlayClient.sessionId;
		const directory = await overlayClient.listDirectory();
		if (!deps.getLiveContext(ctx, overlayGeneration)) return;
		const foundCurrentSession = directory.sessions.find((session) => session.id === mySessionId);
		if (!foundCurrentSession) {
			deps.notifyIfLive(ctx, "Current session is missing from intercom session list", "error", overlayGeneration);
			return;
		}
		currentSession = foundCurrentSession;
		duplicates = duplicateSessionNames(directory.sessions);
		sessions = directory.sessions.filter((session) => session.id !== mySessionId);
	} catch (error) {
      deps.notifyIfLive(ctx, `Failed to list sessions: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }

    const selectedSession = await ctx.ui.custom<SessionInfo | undefined>(
	  (_tui, theme, keybindings, done) =>
		new SessionListOverlay(theme, keybindings, currentSession, sessions, done),
      { overlay: true, signal: ctx.sessionSignal }
    ).catch(() => undefined);

    if (!selectedSession || !deps.getLiveContext(ctx, overlayGeneration)) return;

    try {
      overlayClient = await deps.ensureConnected("overlay", ctx.sessionSignal);
    } catch (error) {
      deps.notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }
    if (!deps.getLiveContext(ctx, overlayGeneration)) return;

    const targetLabel = formatSessionLabel(selectedSession, duplicates);

    let compose: ComposeOverlay | undefined;
    const uiResult = await ctx.ui.custom<ComposeResult>(
      (tui, theme, keybindings, done) => {
        compose = new ComposeOverlay(tui, theme, keybindings, selectedSession, targetLabel, overlayClient, done);
        return compose;
      },
      { overlay: true, signal: ctx.sessionSignal }
    ).catch(() => undefined);

    // Dismissal releases idle UI, not a delivery already admitted by this command.
    const result = compose?.pendingSend ? await compose.pendingSend : uiResult;
    if (result?.sent && result.messageId && result.text) {
      await atomic.appendEntry("intercom_sent", {
        to: selectedSession.name || selectedSession.id,
        message: { text: result.text },
        messageId: result.messageId,
        timestamp: Date.now(),
      });
      deps.notifyIfLive(ctx, `Message sent to ${targetLabel}`, "info", overlayGeneration);
    } else if (result?.unconfirmed) {
      deps.notifyIfLive(ctx, result.unconfirmed, "warning", overlayGeneration);
    }
  }

  atomic.registerCommand("intercom", {
    description: "Open session intercom overlay",
    handler: async (_args, ctx) => openIntercomOverlay(ctx),
  });

  atomic.registerShortcut("alt+m", {
    description: "Open session intercom overlay",
    handler: async (ctx) => openIntercomOverlay(ctx),
  });
}
