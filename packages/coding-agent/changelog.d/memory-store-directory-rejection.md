### Fixed

- A `MemorySessionStore` whose history files reject a request for their directory, instead of reporting why they could not create it, no longer leaves an unhandled rejection when it closes. A release waiting on that request ends with its error, and the session keeps its history in memory.
