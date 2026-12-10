### Added

- Added the Google AI Ultra plan provider, `googleAiUltraProvider({ clientId, clientSecret })` from `@bastani/atomic-ai/providers/google-ai-ultra`, with the new `google-interactions` API. It signs in with Google OAuth (loopback redirect, PKCE and DPoP) and serves Gemini 4 Hydrogen, Neon, Carbon and Gemini 3.5 Flash-Lite on the plan's monthly allowance. It is not in `builtinProviders()`: Google approves the OAuth client of each app separately. See [Google AI Ultra plan](https://docs.bastani.ai/libraries/ai#google-ai-ultra-plan).
- Added `OAuthAuth.signedInLabel`, the text an app shows after a successful sign-in.
