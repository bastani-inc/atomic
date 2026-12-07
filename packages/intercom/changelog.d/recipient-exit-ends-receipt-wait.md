### Fixed

- A sender no longer waits the full eight seconds for a recipient on the same broker that exits cleanly before it confirms saving the message: it hears the uncertain outcome as soon as the recipient leaves. The eight-second wait remains for a recipient whose connection drops without exiting, such as a crash, and for a message delivered through another broker with multi-node routing.
