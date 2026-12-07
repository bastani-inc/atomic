### Fixed

- Atomic no longer starts a second engine beside the one it started early when the early one is slow to say it is ready, as on a busy machine. Atomic now waits for that engine until it announces itself, exits or fails, and starts a fresh one only if the early engine stays silent for 30 seconds. Before, it gave the early engine only 200 ms, and with Node.js (package-manager installs) it could miss an announcement that had already arrived.
