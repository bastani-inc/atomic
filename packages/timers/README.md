# `@bastani/atomic-timers`

Internal deadline-timer helpers for packages in the Atomic monorepo. This private workspace has no dependencies and isn't published to npm; builds embed its source in each consumer.

Each underlying native timer caps at 2,147,483,647 milliseconds (about 24.8 days) and rechecks the deadline before firing, so long waits never overflow.

## Exports

Choose the helper that matches your timing semantics:

- **Elapsed durations (`setLongTimeout`, `sleepFor`) and monotonic deadlines (`setLongTimeoutAt`, `sleepUntil`):** Measure against `performance.now()` and ignore system clock jumps. On platforms where the monotonic clock pauses during system suspend, timers resume counting after wake.
- **Repeating intervals (`setLongInterval`):** Repeat on a monotonic cadence without replaying ticks missed while the event loop was busy.
- **Wall-clock deadlines (`setWallTimeoutAt`):** Schedule against a Unix epoch timestamp in milliseconds (`Date.now()` or a server timestamp). Rechecks the wall clock on every native wake-up (at least once a second while the process runs) so a deadline that passed during suspend finishes shortly after wake, and a clock change can't fire the callback early.
- **Timeout signals (`createTimeoutSignal`):** Return `{ signal, clear() }` backed by an unreferenced `setLongTimeout`. Call `clear()` when the operation finishes first.

## Handle and edge-case behavior

Every timer helper follows these handle and edge-case rules:

- Timer handles expose `clear()`, `ref()`, and `unref()`.
- Promise waits (`sleepFor`, `sleepUntil`) accept an `AbortSignal` and `{ ref?: boolean }`.
- Positive `Infinity` never arms a timer. `NaN`, negative durations, and elapsed deadlines run on the next timer turn.
- A timer exists only while its process runs. To make scheduled work survive a restart, persist the wall-clock timestamp and re-arm the timer on startup.
