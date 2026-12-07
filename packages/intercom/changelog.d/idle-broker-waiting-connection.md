### Fixed

- An Intercom broker that was busy past its 5-second idle window no longer retires with a session's connection already waiting, which made that session register again with a new broker. It now decides whether to retire after it has accepted the connections that are waiting.
