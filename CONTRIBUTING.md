# Contribute to Atomic

This guide is for contributors reporting bugs, running tests, and submitting pull requests to Atomic. For local checkout and build instructions, see [Atomic development setup](DEV_SETUP.md).

## Current status: P0 bugs only

We accept P0 fixes only. A P0 bug has no reasonable workaround and crashes Atomic, loses or corrupts data or session history, causes a security problem, or makes Atomic unusable.

Other bug reports are welcome. Follow the [security policy](SECURITY.md) to report vulnerabilities privately.

Don't open feature or enhancement pull requests. Existing non-P0 pull requests are paused. You can still propose ideas with the Contribution issue template; see [#3331](https://github.com/bastani-inc/atomic/issues/3331).

## Claim an issue

If you're an external contributor, open a proposal issue or describe your approach on an existing issue. Wait for a maintainer to explicitly approve the scope before starting work or opening a pull request. This includes small fixes, docs changes, and draft pull requests. Assignment alone is neither scope approval nor a promise to merge.

Assignments usually last seven days. Post an update if you need more time. Maintainers may release inactive assignments. If someone else is assigned, coordinate with them and a maintainer before opening a competing pull request. Maintainers don't need approval or assignment.

## Get started

Fork and clone the repository, then run `npm ci --ignore-scripts` from the repository root. See [Atomic development setup](DEV_SETUP.md) for prerequisites, build steps, and how to run Atomic locally.

## Development guidelines

Follow these rules when editing code in this repository:

- Use npm for installs, builds, checks, and tests. Bun compiles release binaries and runs `scripts/*.ts`. Don't use Yarn, pnpm, or `bun install`.
- Keep changes focused and follow the existing TypeScript and package conventions. Leave out build output, generated files, and unrelated formatting.
- Add or update tests when behavior changes.

## Testing and checks

Run the checks that cover your change before opening a pull request. Start with `npm run check` and `npm run test:unit`. For broader changes, run `npm run test:all` for the root unit and integration suites.

If you change the docs, or a setting, flag, environment variable, RPC command or slash command they describe, also run `npm run docs:check --workspace=@bastani/atomic`. It fails when a doc names something the code doesn't have, or when the code has a setting or variable no doc names, and it prints the file, line and fix for each problem. If the code can't show a name, such as an example variable name in a sample, add the name and the reason to `packages/coding-agent/scripts/docs-facts-exceptions.json`.

### Per-test timeouts

The root Vitest projects share the 30-second `TEST_TIMEOUT_MS` in [`test/helpers/test-timeout.ts`](test/helpers/test-timeout.ts). Don't duplicate it or set a platform-specific default. Override it only for tests that must do expensive work, such as launching the CLI, and pass a named constant as the third argument. Don't raise a timeout to silence a CI warning.

### Tests run in parallel

If a test fails under load, fix the test and give the work enough time to finish. Base timing assertions on a named constant. Don't skip the test, serialize the suite, or use sharding to hide the failure.

### Provider credentials and live provider tests

Tests clear inherited [provider credentials and endpoints](test/helpers/provider-credential-env.ts) by default. Set any credentials your test needs in the test itself. If it needs debug output, use `withDebugLog` from [`test/helpers/debug-mode.ts`](test/helpers/debug-mode.ts).

Live provider tests skip without credentials. To run them against a real provider, opt in with your key:

```bash
OPENAI_API_KEY=OPENAI_KEY ATOMIC_TEST_KEEP_PROVIDER_CREDENTIALS=1 \
  npm run test --workspace=@bastani/atomic-ai
```

Replace `OPENAI_KEY` with your OpenAI API key.

## Pull requests

External contributors need [scope approval](#claim-an-issue) before opening a pull request. Maintainers may close pull requests without approval. Include the following in every pull request:

- Describe the problem and the fix.
- If you're an external contributor, link the approved issue with `Closes #ISSUE_NUMBER` or `Related: #ISSUE_NUMBER`.
- Include test results or explain why you didn't run tests.
- Call out breaking changes, migration steps, and follow-up work.
- Keep the pull request in draft while you work. Mark it ready for review to start the full [Tests workflow](.github/workflows/test.yml), including the `test (all platforms)` check.

## Skills and orchestration patterns

Write reusable procedures as [skills](packages/coding-agent/docs/skills.md). Use [codemode](packages/coding-agent/docs/codemode.md) and [subagents](packages/coding-agent/docs/subagents.md) to coordinate work.

The release procedures live in [`.agents/skills/`](.agents/skills). Use `/skill:publish-release` to publish and `/skill:release-docs` to refresh the hosted docs.

When changing a procedure, update its `SKILL.md`. Put deterministic Git, GitHub, or docs checks in [`scripts/release/`](scripts/release) with tests. Test against existing refs. Don't merge, tag, or publish to verify a change.

## Questions

Ask questions or share feedback in the [Atomic Discord community](https://discord.gg/9CvdXUGXR4).
