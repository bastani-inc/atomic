# Base checkout and Git trust: mutation-testing changes that can't change behaviour

Mutation testing changes one piece of code at a time and checks that some test fails. This file lists, one line each, the
changes to the base repository checkout and the Git trust of a restored worktree that no test can catch because they
can't change what Atomic does, with the reason. Paths are under `packages/coding-agent/src/`.

# Base repository checkout (`core/snapshots/repo-checkout.ts`)

## Which paths would be one name (`findPathCollisions`)

The folded name of a path is only a key that groups paths: two paths collide exactly when their keys are equal.

- repo-checkout.ts upperCaseEachCharacter: changing the starting `""` to `"Stryker was here!"` can't change behaviour because every key then starts with the same text, so equal keys stay equal and different keys stay different.
- repo-checkout.ts parentOf: changing the `""` returned for a path without a folder to `"Stryker was here!"` can't change behaviour because it is only compared with the parents of the other paths in the same group, and every path in a group has the same depth (folding keeps each `/`), so they all get the same value either way.
- repo-checkout.ts findPathCollisions: changing `!rules.ignoreCase && !rules.ignoreNormalization` to `false` can't change behaviour because with neither rule a path folds to itself, so two different paths never share a key and no group is returned either way.
- repo-checkout.ts findPathCollisions: changing `path.indexOf("/")` to `path.indexOf("")` can't change behaviour because it only adds the empty name as one more key, and no repository path is empty, so that key never gets a second member.
- repo-checkout.ts findPathCollisions: changing `!seen.has(prefix)` to `true`, or dropping `seen.add(prefix)`, can't change behaviour because the names of a key are kept in a set, so seeing a folder again adds nothing.
- repo-checkout.ts findPathCollisions (sorting the groups): changing `a[0]! < b[0]!` to `a[0]! <= b[0]!`, or `a[0]! > b[0]!` to `true` or to `a[0]! >= b[0]!`, can't change behaviour because two groups never start with the same path (a path belongs to one group), so the comparison is never asked about equal names.
- repo-checkout.ts findPathCollisions (sorting the groups): changing `a[0]! > b[0]!` to `false` or to `a[0]! <= b[0]!` can't change behaviour because both sorts Atomic runs on (Node's V8 and Bun's JavaScriptCore) read only whether the comparison is below zero, and that part is unchanged. Checked by sorting 300 shuffled groups with each changed comparison on both runtimes.

## Talking to Git

- repo-checkout.ts checkoutBaseRepository: changing `GIT_TERMINAL_PROMPT: "0"` to `""` can't change behaviour because Git reads an empty `GIT_TERMINAL_PROMPT` as false, the same as `0`: with either value `git credential fill` refuses to ask on the terminal, and only an unset variable makes it ask (checked with Git 2.53).
- repo-checkout.ts checkoutBaseRepository (resolveCommit): changing `res.exitCode === 0` to `true` can't change behaviour because `git rev-parse --verify --quiet` prints nothing on standard output when it fails, so the empty output gives `undefined` either way.
- repo-checkout.ts checkoutBaseRepository: the six changes to the two patterns that read `git ls-remote --symref <url> HEAD` (dropping `^` or `$`, or `\s+` to `\s`) can't change behaviour because Git prints each line as `ref: refs/heads/<branch>`, or a commit hash, then one tab and `HEAD`, with nothing after it and nothing before. A branch whose name is a hash can match the hash pattern without its `^`, but that value is used only when the default branch can't be resolved, and Git prints the `ref:` line only for a branch the fetch then brings in.
- repo-checkout.ts checkoutBaseRepository: changing `if (commit) branch = defaultBranch` to always set the branch can't change behaviour because the branch is used only to check out a commit, which needs `commit`, and is returned as `commit ? branch : undefined`.
- repo-checkout.ts checkoutBaseRepository: changing the `!commit` before fetching a ref by name to `true` can't change behaviour because that fetch asks the remote for the same name the local lookup just found, and gets the same commit. A name that isn't a remote ref (an abbreviated hash, `origin/feature`, `main~1`) makes the fetch fail, and the commit found stays.
- repo-checkout.ts checkoutBaseRepository: changing `fetched.exitCode === 0` to `true` can't change behaviour because Git empties `FETCH_HEAD` when a fetch starts, before it connects, so after a failed fetch `FETCH_HEAD` names no commit. Checked with Git 2.53 for a ref the remote doesn't have, an unreachable server and a missing repository.
- repo-checkout.ts checkoutBaseRepository: changing `ignoreCase || ignoreNormalization` to `true` can't change behaviour because `findPathCollisions` returns no group when the filesystem keeps case and normalization apart; it only lists the tree once more.
- repo-checkout.ts checkoutBaseRepository: dropping `.filter(Boolean)` after splitting `git ls-tree -z` output can't change behaviour because the only empty piece is the one after the final NUL, and an empty name never collides with a repository path.
- repo-checkout.ts checkoutBaseRepository: changing `{ force: true }` to `{}` or `{ force: false }` when removing `FETCH_HEAD` can't change behaviour because the fetch before it always writes `FETCH_HEAD`, empty for an empty repository, so the file is there to remove.

## Folders an operating system makes at the root of a volume (`addVolumeRootExcludes`)

- repo-checkout.ts addVolumeRootExcludes: changing `wanted.length === 0` to `false` can't change behaviour because with no folders to add, no entry is missing, and the function returns before writing anything.

# Git trust of a restored worktree (`core/snapshots/git-trust.ts`)

- git-trust.ts withSnapshotWorktreeTrustedByGit: changing the default `"0"` for a missing `GIT_CONFIG_COUNT` to `""` can't change behaviour because `""` parses as no number, which is treated as zero entries, the same as `"0"`.
- git-trust.ts withSnapshotWorktreeTrustedByGit: changing `count > 0` to `count >= 0` can't change behaviour because a count of zero gives zero existing entries either way.
- git-trust.ts trustSnapshotWorktreeForGit: changing `env[key] !== value` to `true` can't change behaviour because it only writes a variable again with the value it already has.
