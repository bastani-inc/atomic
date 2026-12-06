---
name: bun
description: Run Atomic's TypeScript scripts, start the CLI from source, and build release binaries with Bun. Use when choosing between npm, Node.js, and Bun for an Atomic development task or troubleshooting Bun in this checkout.
metadata:
  internal: true
---

# Use Bun in Atomic

If you develop Atomic, use Bun for TypeScript scripts, for the CLI from source, and for release binaries. Use npm and Node.js for the repository's regular development commands.

## Choose a command

Run these commands from the repository root. See [Development setup](../../../DEV_SETUP.md) for prerequisites and worktree setup.

| Task | Command | Result |
| --- | --- | --- |
| Install dependencies | `npm ci --ignore-scripts` | Installs the versions in `package-lock.json`. |
| Build the development checkout | `npm run build` | Builds the CLI, its compiled dependencies, and the native bindings. |
| Run unit tests | `npm run test:unit` | Runs the unit suite with Vitest on Node.js. |
| Run the repository type checks | `npm run typecheck` | Runs the workspace type checks, including `bun check`. |
| Run the CLI from source | `bun packages/coding-agent/src/cli.ts --help` | Prints CLI options without starting an interactive session. |

Keep `package-lock.json` as the only lockfile. Don't use `bun install` or `bun add` in this repository. Don't replace the Node.js test suite with `bun test`; some fixtures use Bun, but the suite still runs with Vitest. For tests that need an operation from Bun, see [Replacing Bun globals in tests](../../../AGENTS.md#replacing-bun-globals-in-tests).

## Run a TypeScript script

1. Check `bun --version` against `engines.bun` in the root `package.json`. If the version is too old, see [Development setup](../../../DEV_SETUP.md).
2. Run a repository script with `bun run`, followed by its path and arguments. To see the docs maintenance script's commands, run:

   ```sh
   bun run scripts/release/release-docs.ts --help
   ```

   The script prints a JSON object with its supported commands.

`bun run` runs TypeScript without checking its types. Run `npm run typecheck` separately. If you need the Bun type checker in isolation, `bun check --no-script` selects the checker even when `package.json` defines a `check` script. Use the npm command for the complete repository check.

## Build a release binary

The [binary build script](../../../scripts/build-binaries.sh) uses `bun build --compile` to package the CLI and Bun runtime into an executable. The script also prepares the files the executable needs. Use the [release procedure](../publish-release/SKILL.md) for a release; don't treat a standalone `bun build --compile` as a release build or a type check.
