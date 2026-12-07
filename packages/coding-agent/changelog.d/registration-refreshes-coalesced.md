### Fixed

- Sessions that open or resume together no longer each start a full model catalog refresh. Every session registers its extension providers with the shared model runtime, and until now each registration started its own background pass that reloaded the model config and re-read every provider's model file, so ten sessions restored at once ran ten passes side by side. Registrations that arrive while a pass runs now share one more pass after it, and `whenRegistrationRefreshesSettled()` still waits for that pass.
