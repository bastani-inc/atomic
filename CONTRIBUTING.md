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

## Write the docs

User-facing docs follow the [technical-documentation skill](packages/subagents/skills/technical-documentation/SKILL.md) and Simplified Technical English (ASD-STE100). When the two rules are different, use the stricter rule. Obey these limits:

- Write a maximum of 20 words in a procedure sentence and 25 words in a descriptive sentence.
- Write one instruction in each sentence. Write each step as a command, for example "Run `atomic update`."
- Use the active voice. Put a condition before the instruction.
- Do not use phrasal verbs, such as "set up" or "turn on". Do not use contractions, such as "don't".
- Use one term for each concept, and use the same term in all the docs.
- Keep the exact words of UI text, error messages, commands, and code samples that you quote.

Before you open a pull request, [check the docs against the code](#check-docs-against-the-code).

## Testing and checks

Run the checks that cover your change before opening a pull request. Start with `npm run check` and `npm run test:unit`. For broader changes, run `npm run test:all` for the root unit and integration suites.

If you change a doc, or a setting, flag, environment variable, RPC command, or slash command that a doc describes, also [check the docs against the code](#check-docs-against-the-code).

### Check docs against the code

The docs facts check fails when a doc names a setting, `atomic` command or flag, environment variable, RPC command, slash command, extension event, keybinding, npm script, or repository path that the code doesn't have. It also fails when the code has a setting, environment variable, RPC command, or extension event that no doc names. It checks flags in `atomic` commands, in code blocks and inline code, and in the first column of tables headed **Option** or **Flag** in the CLI reference and `packages/coding-agent/README.md`, or anywhere else when the sentence before the table names an `atomic` command. It reads files as text and needs no build or network.

Before you begin, install Bun 1.4.5 or later, as [Atomic development setup](DEV_SETUP.md) describes.

1. From the repository root, run the docs checks:

   ```bash
   npm run docs:check --workspace=@bastani/atomic
   ```

   This runs the changelog mirror check, the link check, and the docs facts check. To run only the docs facts check, run `bun run scripts/check-docs-facts.ts` from `packages/coding-agent`.

2. Fix each problem the check prints. Each line names the file and line, the check, the name that doesn't match, and the closest known name when there is one. For example, a misspelled flag in the CLI reference's options table prints:

   ```text
   packages/coding-agent/docs/reference/cli.md:127: [flag] `--no-toolz` is not parsed by any atomic command. Did you mean `--no-tools`?
   ```

   Fix the doc when it's wrong, and fix the code when it lacks what the doc describes. A problem about a name that no doc mentions points at the code that defines or reads the name.

3. Run the command again, and confirm that it prints `Docs facts check passed`.

CI runs the same command in the `static-checks` job, which `test (all platforms)` requires, and shows each problem as an annotation on its line.

#### Name a build output or a build script variable

A contributor guide, such as this file or `DEV_SETUP.md`, can name a variable that only the repository's scripts read, such as `ATOMIC_BUILD_FORCE`, and a build output that a fresh checkout doesn't have, such as `packages/coding-agent/dist`. Build outputs are listed in `packages/coding-agent/scripts/docs-facts-generated-paths.json`, each with the command that creates it; `*` stands for one folder:

```json
{
	"packages/*/dist": "npm run build",
	"packages/coding-agent/binaries": "./scripts/build-binaries.sh"
}
```

To let the docs name another build output, add it to that file. The check fails when `.gitignore` doesn't ignore a listed path or when its command doesn't exist.

#### Allow a deliberate exception

When the code can't show a name, add the name to `packages/coding-agent/scripts/docs-facts-exceptions.json` under its category, with the reason as its value. For example, the following entry allows a variable name that the reader chooses in a storage sample:

```json
{
	"env": {
		"ATOMIC_DB_PASSWORD": "An example name for the environment variable a storage adapter's secret reads; the reader chooses it."
	}
}
```

The following table describes each category:

| Category | Use it for |
| --- | --- |
| `env` | A variable a doc names that the source never reads or sets, such as a name the reader chooses |
| `internalEnv` | A variable the source reads that users don't set, such as one Atomic passes to its own child processes |
| `undocumentedSettings` | A settings key that `settings.md` leaves out on purpose |
| `slashCommands` | A slash command a doc names that isn't built in, such as one an example extension registers |
| `commands` | An `atomic` command or action that the CLI accepts but the check doesn't find in its help text or dispatch code |
| `flags` | A flag no parser reads, such as one an example extension registers |

Each entry needs a reason and must still hide a problem. When a change to the code or the docs makes an entry unnecessary, the check reports it as stale; remove it.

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
