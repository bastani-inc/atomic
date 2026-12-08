### Fixed

- Multi-node Intercom delivery now preserves per-`(sender, target)` FIFO order when a shared-route outbox reply follows local sends. Outbox deliveries wait until earlier local sends finish their batched sync and reach the recipient socket ([#8055](https://github.com/bastani-inc/atomic/pull/8055)).
