### Fixed

- A session rewritten while two Atomic processes indexed it for history search, for example by a session's write-time indexing and `atomic storage index`, could end up with an index that held its text from before the rewrite. A history search of that session then missed what the session now held. The index of a rewritten session is now always built from the session's current text.
