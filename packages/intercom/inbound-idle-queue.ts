import { type InboundMessageEntry, mayStartTurn, maySupplyReplyContext } from "./intercom-utils.js";

export interface InboundIdleClaim {
  entries: InboundMessageEntry[];
  isCurrent(): boolean;
  rollbackFrom(index: number): void;
}

/** How one idle batch is written: a host with batch send uses `triggerTurn`, others send entry by entry with `sendOptions`. */
export interface IdleBatchPlan {
  /** True only when the batch holds an entry allowed to start a turn. */
  triggerTurn: boolean;
  /** The first entry allowed to supply reply context; never a history-only card. */
  replyContext?: InboundMessageEntry;
  /** In queue order: history before the first turn-starting entry is written without a turn, later entries follow it. */
  sendOptions: Array<{ triggerTurn: boolean } | { deliverAs: "followUp" }>;
}

/**
 * #3761: plan an idle batch from what each entry may do, not from its position, so a history-only card never starts a
 * turn or becomes the reply target however the entries around it left the queue.
 */
export function planIdleBatch(entries: readonly InboundMessageEntry[]): IdleBatchPlan {
  const starter = entries.findIndex(mayStartTurn);
  return {
    triggerTurn: starter >= 0,
    replyContext: starter >= 0 ? entries.find(maySupplyReplyContext) : undefined,
    sendOptions: entries.map((_, index) =>
      starter < 0 || index < starter ? { triggerTurn: false } : index === starter ? { triggerTurn: true } : { deliverAs: "followUp" }),
  };
}

/**
 * How messages a busy main session kept waiting past the bound are sent together: saved as cards while it works, and
 * read at its next step, as task completion notices are. Not as a follow-up: a session that keeps taking steering, such
 * as one answering notices from many subagents, never stops, so it would never read a follow-up.
 */
export function busySessionDeliveryOptions(entries: readonly InboundMessageEntry[]) {
  return {
    triggerTurn: planIdleBatch(entries).triggerTurn,
    persistWhenStreaming: true,
    stageAdmissionKeys: entries.map((entry) => `intercom:${entry.message.id}`),
  } as const;
}

/**
 * FIFO ownership for ordinary inbound messages accepted while the parent is
 * busy. A terminal barrier may claim only entries from its exact child session
 * target; unrelated children retain their original queue positions.
 *
 * #3761: each message id is queued once, and a message already shown in the
 * session (in `consumedIds`) is never handed out again, whichever of the idle
 * flush, foreground-detach or terminal-barrier paths takes it. `consumedIds` is
 * read once per operation, not once per queued entry.
 */
const NONE_CONSUMED: ReadonlySet<string> = new Set();

export class InboundIdleQueue {
  private entries: InboundMessageEntry[] = [];
  private generation = 0;
  /** When each entry was queued, by `performance.now()`: a wall clock that steps back never reorders them. */
  private readonly queuedAt = new WeakMap<InboundMessageEntry, number>();

  constructor(private readonly consumedIds: () => ReadonlySet<string> = () => NONE_CONSUMED) {}

  private dropConsumed(): void {
    const consumed = this.consumedIds();
    this.entries = this.entries.filter((entry) => !consumed.has(entry.message.id));
  }

  get size(): number {
    return this.entries.length;
  }

  enqueue(entry: InboundMessageEntry): boolean {
    if (this.consumedIds().has(entry.message.id) || this.entries.some((queued) => queued.message.id === entry.message.id)) return false;
    this.entries.push(entry);
    this.queuedAt.set(entry, performance.now());
    return true;
  }

  /**
   * Takes the messages queued at or before `cutoff` (by `performance.now()`) from the front of the queue, in arrival
   * order: the ones a session that stays busy has kept waiting long enough. It stops at the first one that has not
   * waited that long, so no message is ever taken ahead of one that arrived before it.
   */
  takeQueuedBy(cutoff: number): InboundMessageEntry[] {
    this.dropConsumed();
    let count = 0;
    while (count < this.entries.length && (this.queuedAt.get(this.entries[count]!) ?? 0) <= cutoff) count++;
    return this.entries.splice(0, count);
  }

  has(entry: InboundMessageEntry): boolean {
    return this.entries.includes(entry);
  }

  remove(entry: InboundMessageEntry): boolean {
    const index = this.entries.indexOf(entry);
    if (index < 0) return false;
    this.entries.splice(index, 1);
    return !this.consumedIds().has(entry.message.id);
  }

  /**
   * Takes the queued messages from `senderId`, in arrival order. A later message from that sender admitted at once
   * writes these first, so one sender's messages reach the session in the order they arrived.
   */
  takeFromSender(senderId: string): InboundMessageEntry[] {
    this.dropConsumed();
    const taken = this.entries.filter((entry) => entry.from.id === senderId);
    if (taken.length > 0) this.entries = this.entries.filter((entry) => entry.from.id !== senderId);
    return taken;
  }

  /**
   * Takes `entry` and the messages from the same sender queued before it, in arrival order; nothing when `entry` is no
   * longer queued. Messages from that sender queued after it stay, so surfacing one message never moves a later one.
   */
  takeFromSenderThrough(entry: InboundMessageEntry): InboundMessageEntry[] {
    this.dropConsumed();
    const index = this.entries.indexOf(entry);
    if (index < 0) return [];
    const taken = this.entries.filter((queued, position) => position <= index && queued.from.id === entry.from.id);
    const takenSet = new Set(taken);
    this.entries = this.entries.filter((queued) => !takenSet.has(queued));
    return taken;
  }

  drain(): InboundMessageEntry[] {
    this.dropConsumed();
    const entries = this.entries;
    this.entries = [];
    return entries;
  }

  claimOrdinarySourceTargets(runId: string, sourceSessionTargets: readonly string[], terminalAt = Number.POSITIVE_INFINITY): InboundIdleClaim {
    this.dropConsumed();
    const targets = new Set(sourceSessionTargets);
    const generation = this.generation;
    const original = this.entries;
    const legacyIdsByName = new Map<string, Set<string>>();
    for (const entry of original) {
      if (entry.message.source?.subagentRunId !== undefined || entry.from.name === undefined) continue;
      const ids = legacyIdsByName.get(entry.from.name) ?? new Set<string>();
      ids.add(entry.from.id);
      legacyIdsByName.set(entry.from.name, ids);
    }
    const selected = original.filter((entry) => {
      if (entry.message.expectsReply) return false;
      if (entry.message.timestamp > terminalAt) return false;
      const idMatches = targets.has(entry.from.id);
      const nameMatches = entry.from.name !== undefined && targets.has(entry.from.name);
      if (!idMatches && !nameMatches) return false;
      const sourceRunId = entry.message.source?.subagentRunId;
      if (sourceRunId !== undefined) return sourceRunId === runId;
      return idMatches || (entry.from.name !== undefined && legacyIdsByName.get(entry.from.name)?.size === 1);
    });
    const selectedSet = new Set(selected);
    const originalSet = new Set(original);
    this.entries = original.filter((entry) => !selectedSet.has(entry));
    let settled = false;
    return {
      entries: selected,
      isCurrent: () => generation === this.generation,
      rollbackFrom: (index) => {
        if (settled || generation !== this.generation) return;
        settled = true;
        const undelivered = new Set(selected.slice(index));
        const laterEntries = this.entries.filter((entry) => !originalSet.has(entry));
        this.entries = original
          .filter((entry) => !selectedSet.has(entry) || undelivered.has(entry))
          .concat(laterEntries);
      },
    };
  }

  clear(): void {
    this.generation++;
    this.entries = [];
  }
}
