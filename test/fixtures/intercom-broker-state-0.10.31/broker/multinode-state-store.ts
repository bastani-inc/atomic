// The values 0.10.31's `multinode-state-store.ts` gives the constants the stores in this folder read from it at run
// time (their other imports from that module are types only). See ../README.md.
export const BROKER_LEASE_STALE_AFTER_MS = 30_000;
export const OUTBOX_CLAIM_STALE_AFTER_MS = 30_000;
export const OUTBOX_BACKUP_POLL_INTERVAL_MS = 30_000;
export const LOST_SWEEP_STALE_AFTER_MS = 2 * OUTBOX_BACKUP_POLL_INTERVAL_MS;
export const LOST_SWEEP_MAINTENANCE = { kind: "maintenance", task: "lost-recipients" } as const;
export const KNOWN_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOX_TARGET_MAX_ROWS = 1_000;
export const OUTBOX_TARGET_MAX_BYTES = 64 * 1024 * 1024;
export const OUTBOX_EXPIRED_REASON = `The recipient did not return within the known-session retention of ${
	KNOWN_SESSION_RETENTION_MS / (24 * 60 * 60 * 1000)
} days; the queued message expired undelivered`;
export const SETTLED_ASK_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;
