### Fixed

- Sessions that open or resume together no longer start overlapping background model catalog refreshes. Every session registers its extension providers with the shared model runtime; previously each registration started its own background pass to reload the model config and, when registrations arrived while an earlier pass was reading provider model files, ran concurrent full passes side by side. Registrations that arrive while a pass runs now share one follow-up pass after it, and `whenRegistrationRefreshesSettled()` waits for that pass too.
