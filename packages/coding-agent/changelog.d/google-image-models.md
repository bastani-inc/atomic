### Added

- Google's Nano Banana image models are available under `google-images` with your Gemini API key: `gemini-nano-banana-3`, `gemini-nano-banana-2.1`, `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image`, `gemini-3-pro-image`, and `gemini-2.5-flash-image`. Codemode's `models.generateImages()` and `ctx.modelRegistry.generateImages()` take `size`, `outputFormat` (including layered SVG on Nano Banana 3), `background`, and `complexity` for them, and refuse options Google doesn't support before sending the request ([#8124](https://github.com/bastani-inc/atomic/pull/8124)).
