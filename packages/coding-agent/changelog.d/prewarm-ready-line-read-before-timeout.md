### Fixed

- On a busy machine, Atomic installed with a package manager (which runs on Node.js) no longer discards the engine it started early and starts a second one. When the early engine announced that it was ready while Atomic was still loading, Atomic now reads that announcement before it decides.
