### Breaking Changes

- If Atomic crashed just before you upgraded, messages queued for ended subagents are reported as lost once. Each sender is told once that its message was lost, and none of those messages is delivered later. After an orderly exit, an upgrade keeps them as before.

### Fixed

- A broker on a busy disk no longer stops answering its sessions in two places. The first is when it gives up on its store of messages for subagents that ended. The second is just after it starts, when it hands on the lock it took to start. The broker now writes the store's retired marker, and the lock's new generation, off its own thread. It still decides within its usual wait whether the store keeps those messages, and the next broker still drops what the store held, even if the marker was never written. A store that opens after the broker gave it up, or after a newer broker took over its directory, is closed unused.
