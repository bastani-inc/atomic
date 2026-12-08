### Fixed

- Multi-node Intercom routing now preserves per-`(sender, target)` FIFO delivery order when a shared-route outbox reply follows plain local sends whose local delivery-record sync is still in flight, keeping local sends batched into a single sync while ensuring outbox deliveries wait until earlier local writes reach the recipient socket ([#8055](https://github.com/bastani-inc/atomic/pull/8055))
