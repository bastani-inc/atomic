import type { Component, TUI } from "@bastani/atomic-tui";
import { clickableKeysHint, type KeyId, truncateToWidth, visibleWidth } from "@bastani/atomic-tui";
import type { KeybindingsManager, Theme } from "@bastani/atomic";
import type { IntercomClient } from "../broker/client.js";
import { outcomeUnknownResult, undeliveredText } from "../send-outcome-text.js";
import type { SessionInfo } from "../types.js";
import { terminalSafeLabel } from "./terminal-text.js";

function formatKeyLabel(key: string): string {
  return key
    .split("+")
    .map((part) => {
      const lower = part.toLowerCase();
      if (["ctrl", "cmd", "alt", "shift"].includes(lower)) return lower.toUpperCase();
      if (lower === "esc" || lower === "escape") return "Escape";
      if (lower === "enter") return "Enter";
      if (/^[a-z]$/.test(lower)) return lower.toUpperCase();
      return part;
    })
    .join("+");
}

/** `Enter: Send`: the keys and what they do. A click on a key's text presses that key. */
function keysHint(keys: readonly KeyId[], label: string): string {
  return clickableKeysHint(
    keys.map((key, index) => ({ text: `${formatKeyLabel(key)}${index < keys.length - 1 ? "/" : ""}`, key })),
    label,
  );
}

export interface ComposeResult {
  sent: boolean;
  messageId?: string;
  text?: string;
  /** The message may have reached its recipient, which Intercom could not confirm: what to tell the user. */
  unconfirmed?: string;
}

export class ComposeOverlay implements Component {
  private tui: TUI;
  private theme: Theme;
  private keybindings: KeybindingsManager;
  private target: SessionInfo;
  private targetLabel: string;
  private client: IntercomClient;
  private done: (result: ComposeResult) => void;
  private inputBuffer: string = "";
  private sending: boolean = false;
  private error: string | null = null;
  private sendOperation: Promise<ComposeResult | undefined> | undefined;

  /** A started delivery outlives the custom UI mount that initiated it. */
  get pendingSend(): Promise<ComposeResult | undefined> | undefined {
    return this.sendOperation;
  }

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    target: SessionInfo,
    targetLabel: string,
    client: IntercomClient,
    done: (result: ComposeResult) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.target = target;
    this.targetLabel = targetLabel;
    this.client = client;
    this.done = done;
  }

  invalidate(): void {}

  handleInput(data: string): boolean {
    if (this.sending) return false;
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.done({ sent: false });
      return true;
    }

    if (data.startsWith("\x1b")) {
      return false;
    }

    if (this.keybindings.matches(data, "tui.select.confirm")) {
      if (this.inputBuffer.trim()) {
        this.sendOperation = this.sendMessage();
      }
      return true;
    }

    if (this.keybindings.matches(data, "tui.editor.deleteCharBackward")) {
      this.inputBuffer = [...this.inputBuffer].slice(0, -1).join("");
      this.tui.requestRender();
      return true;
    }

    const printable = [...data].filter(c => c >= " ").join("");
    if (printable) {
      this.inputBuffer += printable;
      this.tui.requestRender();
      return true;
    }
    return false;
  }

  private async sendMessage(): Promise<ComposeResult | undefined> {
    this.sending = true;
    this.error = null;
    this.tui.requestRender();

    try {
      const result = await this.client.send(this.target.id, {
        text: this.inputBuffer.trim(),
      });

      if (!result.delivered) {
        // It may have arrived: the overlay closes with that said, instead of offering the same text to send again.
        if (outcomeUnknownResult(result)) {
          const unconfirmed = {
            sent: false,
            unconfirmed: undeliveredText("Message", this.targetLabel, result.reason ?? "", true),
          };
          this.done(unconfirmed);
          return unconfirmed;
        }
        this.error = result.reason ?? "Message not delivered. Session may not exist or has disconnected.";
        this.sending = false;
        this.tui.requestRender();
        return;
      }

      const sent = {
        sent: true,
        messageId: result.id,
        text: this.inputBuffer.trim(),
      };
      this.done(sent);
      return sent;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.sending = false;
      this.tui.requestRender();
    }
  }

  render(width: number): string[] {
    const innerWidth = Math.max(24, Math.min(width - 2, 72));
    const contentWidth = Math.max(1, innerWidth - 2);
    const footer = `${keysHint(this.keybindings.getKeys("tui.select.confirm"), ": Send")} • ${keysHint(this.keybindings.getKeys("tui.select.cancel"), ": Close")}`;
    const border = (text: string) => this.theme.fg("accent", text);
    const row = (text = "") => {
      const clipped = truncateToWidth(text, contentWidth, "", true);
      return `${border("│")}${clipped}${" ".repeat(Math.max(0, contentWidth - visibleWidth(clipped)))}${border("│")}`;
    };

    const lines: string[] = [];
    lines.push(border(`╭${"─".repeat(contentWidth)}╮`));
    lines.push(row(this.theme.bold(` Send to: ${terminalSafeLabel(this.targetLabel)}`)));
    lines.push(row(this.theme.fg("dim", ` ${terminalSafeLabel(this.target.cwd)} • ${terminalSafeLabel(this.target.model)}`)));
    lines.push(border(`├${"─".repeat(contentWidth)}┤`));
    lines.push(row());

    if (this.sending) {
      lines.push(row(this.theme.fg("dim", " Sending...")));
    } else if (this.error) {
      lines.push(row(this.theme.fg("error", ` Error: ${this.error}`)));
      lines.push(row());
      lines.push(row(` > ${this.inputBuffer}█`));
    } else {
      lines.push(row(` > ${this.inputBuffer}█`));
    }

    lines.push(row());
    lines.push(border(`├${"─".repeat(contentWidth)}┤`));
    lines.push(row(this.theme.fg("dim", ` ${footer}`)));
    lines.push(border(`╰${"─".repeat(contentWidth)}╯`));

    return lines;
  }
}
