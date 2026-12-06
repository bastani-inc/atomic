### Changed

- An OpenAI Codex request encodes its JSON body only when it goes over SSE or a transport failure report needs its size: a request sent over WebSocket, which sends its own frame, no longer serializes the whole body a second time ([#7304](https://github.com/bastani-inc/atomic/pull/7304)).
