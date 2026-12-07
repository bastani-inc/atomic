### Fixed

- A broker on a busy disk no longer stops answering its sessions in two places. The first is when it gives up on its store of messages for subagents that ended. The second is just after it starts, when it hands on the lock it took to start. Writing the store's retired marker, and the directory renames that hand on the lock, now run off the broker's thread. The sessions are still told their messages are kept in memory only after the marker is written. A store that opens during that write is closed, not used.
