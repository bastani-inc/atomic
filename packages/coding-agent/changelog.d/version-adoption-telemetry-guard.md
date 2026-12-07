### Fixed

- Version-adoption pings now skip development `0.0.0` builds and installs whose global `settings.json` cannot be loaded or saved, send at most one ping per release version per install even when multiple interactive sessions start at once, and back off silently on HTTP 429 or 5xx responses (honoring `Retry-After` up to 24 hours, or backing off exponentially without retrying).
