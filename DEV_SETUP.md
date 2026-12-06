# Atomic development setup

This guide is for contributors setting up a local checkout to build, run, and test Atomic. For issue scope rules and pull request requirements, see [Contribute to Atomic](CONTRIBUTING.md).

## Before you begin

Before you clone and build Atomic, confirm you have the following tools installed:

- [Node.js](https://nodejs.org) 24.20.0 or later for npm and most tests. CI runs the newest Node.js release that satisfies `engines.node` in the root `package.json`.
- [Bun](https://bun.sh) 1.4.5 or later to run the CLI from source, typecheck, and run TypeScript scripts. On Linux, its installer needs `unzip`.
- [rustup](https://rustup.rs) with `cargo` on your `PATH` to build the native bindings. The first time `cargo` runs in the checkout, rustup installs the Rust release that `rust-toolchain.toml` pins, the one CI and the release build use.
- A C compiler and linker for the native bindings: `build-essential` on Debian or Ubuntu, the Xcode Command Line Tools on macOS, or the Visual Studio C++ Build Tools on Windows.

## Install

Clone the repository (or your fork; use `git@github.com:bastani-inc/atomic.git` if you clone over SSH), then install dependencies from the workspace root:

```bash
git clone https://github.com/bastani-inc/atomic.git
cd atomic
npm ci --ignore-scripts
```

Use `npm install` to add dependencies. Keep `package-lock.json` as the only lockfile. Don't use Yarn, pnpm, or `bun install`.

`npm ci --ignore-scripts` skips Git hook setup. Run `npm run hooks:install` to install the hooks from [`prek.toml`](prek.toml).

## Git worktrees

To work on several branches at once, add a [Git worktree](https://git-scm.com/docs/git-worktree) and set it up from inside it:

```bash
git worktree add -b BRANCH_NAME ../atomic-worktrees/BRANCH_NAME origin/main
cd ../atomic-worktrees/BRANCH_NAME
node scripts/worktree-setup.mjs
```

Replace `BRANCH_NAME` with your feature or fix branch name.

When the worktree's `package-lock.json` matches the main checkout's, the script links the main checkout's installed packages instead of installing them again. The workspace packages, `.bin` entries, Vitest, and the build caches stay in the worktree. When the lockfiles differ, it runs `npm ci --ignore-scripts` in the worktree instead. Either way it finishes with `npm run build`; pass `--no-build` to skip that. Rerun it after the lockfile changes on either side.

In a worktree whose packages the script linked, never run `npm install` or `npm ci`: npm installs through the links into the main checkout's packages. Rerun `node scripts/worktree-setup.mjs` instead.

Don't link the whole `node_modules` directory to the main checkout. The workspace packages would then resolve to the main checkout's `packages/`, so tests that start child processes would run the main checkout's build. Vitest also fails some imports with `Cannot find module '<worktree>/string_decoder'`. The test suites refuse to start in a worktree set up that way.

## Build

Build the CLI, compiled dependencies, and native bindings from the workspace root:

```bash
npm run build
```

Run it before you start the CLI or run tests, and again after you pull changes, switch branches, or run `npm ci`. It fetches model catalogs as needed and runs only the steps whose inputs or outputs changed.

The command works over any earlier build. When it can't reuse the last build of the Atomic package, for example after `npm ci` or after you check out a commit that removes a source file, it empties `packages/coding-agent/dist` and builds it from scratch. No file of an earlier build stays in it.

The native bindings build with only the Rust flags in the repository's `.cargo/config.toml`. Your own cargo configuration, such as `target-cpu=native` in `~/.cargo/config.toml`, and `RUSTFLAGS` don't apply, so a binding you build runs on every machine of its platform. Each build writes a record beside the binding in `packages/natives/native`, such as `atomic_natives.linux-x64-gnu.node.build.json`, and `scripts/build-binaries.sh` packs a binding into a release archive only when that record shows that the checkout's current sources and the repository's Rust flags built it.

To rebuild every step, run `npm run build -- --force`, or set `ATOMIC_BUILD_FORCE=1`. A forced build also builds the Atomic package from an empty `packages/coding-agent/dist`.

### Confirm the build

1. Run `npm run build` again. Every step reports that it's up to date:

   ```text
   [build] schema: up to date
   ...
   [build] atomic: up to date
   ```

2. Run the compiled CLI:

   ```bash
   node packages/coding-agent/dist/cli.js --version
   ```

   It prints the package version, `0.0.0` on `main`.

### Fix a failed build

Find what you see in the following list, and apply its fix:

- `cannot remove packages/coding-agent/dist`: a program has a file in that folder open, such as an Atomic you started with `node packages/coding-agent/dist/cli.js`. Stop that program, then run `npm run build` again.
- `Failed to build Atomic native bindings`: the lines above it name the cause. For `` linker `cc` not found `` or another compiler error, install a C compiler and linker. If `cargo` isn't found, install rustup (see [Before you begin](#before-you-begin)). If cargo says the toolchain `rust-toolchain.toml` names isn't installed, your rustup doesn't install toolchains automatically: run `rustup toolchain install` in the checkout. Then run `npm run build` again.
- A workspace package or native binding is missing when you run the CLI or tests: run `npm run build` again rather than reinstalling dependencies.
- Any other failure that a second `npm run build` doesn't fix: run `npm run build -- --force`.

### Build a release archive

To build the standalone archive for this machine the way a release builds it, run:

```bash
./scripts/build-binaries.sh --skip-deps --platform PLATFORM
```

Replace `PLATFORM` with this machine's platform: `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `windows-x64`, or `windows-arm64`, or `linux-x64-musl` or `linux-arm64-musl` on a musl-based Linux such as Alpine. The musl archives also need `patchelf`. The script builds every package from an empty `dist`, and builds this machine's native binding unless its last build used the same sources. It writes the archive to `packages/coding-agent/binaries`.

The script refuses a platform other than this machine's, because it can't tell which sources a native binding staged for that platform came from. To pack bindings you built from this checkout on the other platforms, copy each one with its `.build.json` record to `packages/natives/native/` and add `--use-staged-natives`. The script then packs those bindings, after checking that each record shows this checkout's sources and the repository's Rust flags built it.

To confirm the archive runs on Linux or macOS, extract it and print its version:

```bash
mkdir -p /tmp/atomic-archive
tar -xzf packages/coding-agent/binaries/atomic-PLATFORM.tar.gz -C /tmp/atomic-archive
/tmp/atomic-archive/atomic/atomic --version
```

It prints the package version, `0.0.0` on `main`.

## Run from source

Start Atomic with Bun:

```bash
bun packages/coding-agent/src/cli.ts
```

Add `--help` to see the options or `-p "List files in this repo"` for a single prompt. To try the compiled CLI after a build, run `node packages/coding-agent/dist/cli.js`.

## Test

Pick the suite that covers your change:

- `npm run test:unit` runs the root unit tests.
- `npm run test:integration` runs the root integration tests.
- `npm run test:all` runs both of those suites.
- `npm run test:ci-contracts` runs the CI and release contract tests.
- `npm run test --workspace=@bastani/atomic` runs the coding agent suite under Node.
- `npm run test:scripts` runs the tests for repository scripts.

To run one root test file, pass its path after `--`:

```bash
npm run test:unit -- test/unit/config-package-identity.test.ts
```

CI runs one job per suite and OS so one pull request leaves room for others on the shared Namespace runners. Use the same npm commands locally. See the [CI guide](docs/ci.md#tests) for worker counts and job time limits.

Finish builds and typechecks before starting tests so they don't rewrite files the tests are loading. See [Testing in AGENTS.md](AGENTS.md#testing) for test conventions.

## Lint and format

Run `npm run check` before submitting a change. It runs Biome, the type checks, and the interactive event-loop check.

Use `npm run typecheck` to run the type checks alone, and `npm run format` to apply Biome formatting.

## What's next

Explore these guides for repository rules, CI workflows, and user documentation:

- [Contribute to Atomic](CONTRIBUTING.md) for issue approval and pull requests.
- [AGENTS.md](AGENTS.md) for repository commands and development rules.
- [Atomic CLI docs](packages/coding-agent/docs/) and [SDK examples](packages/coding-agent/examples/sdk/README.md) for CLI and SDK usage.
- [CI guide](docs/ci.md) for the [Tests workflow](.github/workflows/test.yml) and its required `test (all platforms)` check.
- [Release skill](.agents/skills/publish-release/SKILL.md) for cutting a release tag and following the [Publish workflow](.github/workflows/publish.yml). Keep package versions at `0.0.0` on `main` and other release bases.
