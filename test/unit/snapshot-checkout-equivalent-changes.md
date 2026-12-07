# Base checkout and Git trust: mutation-testing changes that can't change behaviour

Mutation testing changes one piece of code at a time and checks that some test fails. This file lists, one line each, the
changes to the base repository checkout and the Git trust of a restored worktree that no test can catch because they
can't change what Atomic does, with the reason. Paths are under `packages/coding-agent/src/`.

# Base repository checkout (`core/snapshots/repo-checkout.ts`)

## Which paths would be one name (`findPathCollisions`)

The folded name of a path is only a key: paths in one folder whose keys are equal are the candidates, and the image volume itself decides which of them it stores as one name.

- repo-checkout.ts upperCaseEachCharacter: changing the starting `""` to `"Stryker was here!"` can't change behaviour because every key then starts with the same text, so equal keys stay equal and different keys stay different.
- repo-checkout.ts parentOf: changing the `""` returned for a path without a folder to `"Stryker was here!"` can't change behaviour because it only sorts paths that fold to one name into their folders, and those paths all have the same depth (folding keeps each `/`), so paths without a folder still share one folder either way.
- repo-checkout.ts findPathCollisions: changing `!rules.ignoreCase && !rules.ignoreNormalization` to `false` can't change behaviour because with neither rule a path folds to itself, so two different paths never share a key and no group is returned either way.
- repo-checkout.ts findPathCollisions: changing `path.indexOf("/")` to `path.indexOf("")` can't change behaviour because it only adds the empty name as one more key, and no repository path is empty, so that key never gets a second member.
- repo-checkout.ts findPathCollisions: changing `!seen.has(prefix)` to `true`, or dropping `seen.add(prefix)`, can't change behaviour because the names of a key are kept in a set, so seeing a folder again adds nothing.
- repo-checkout.ts findPathCollisions: changing `names.size < 2` to `false` can't change behaviour because a key with one name gives one folder holding one path, and `siblings.length > 1` drops it all the same.
- repo-checkout.ts findPathCollisions (sorting the groups): changing `a[0]! < b[0]!` to `a[0]! <= b[0]!`, or `a[0]! > b[0]!` to `true` or to `a[0]! >= b[0]!`, can't change behaviour because two groups never start with the same path (a path belongs to one group), so the comparison is never asked about equal names.
- repo-checkout.ts findPathCollisions (sorting the groups): changing `a[0]! > b[0]!` to `false` or to `a[0]! <= b[0]!` can't change behaviour because both sorts Atomic runs on (Node's V8 and Bun's JavaScriptCore) read only whether the comparison is below zero, and that part is unchanged. Checked by sorting 300 shuffled groups with each changed comparison on both runtimes.

## Talking to Git

- repo-checkout.ts checkoutBaseRepository: changing `GIT_TERMINAL_PROMPT: "0"` to `""` can't change behaviour because Git reads an empty `GIT_TERMINAL_PROMPT` as false, the same as `0`: with either value `git credential fill` refuses to ask on the terminal, and only an unset variable makes it ask (checked with Git 2.53).
- repo-checkout.ts checkoutBaseRepository (resolveCommit): changing `res.exitCode === 0` to `true` can't change behaviour because `git rev-parse --verify --quiet` prints nothing on standard output when it fails, so the empty output gives `undefined` either way.
- repo-checkout.ts checkoutBaseRepository: in `/^ref: refs\/heads\/(\S+)\s+HEAD$/mu` and `/^([0-9a-f]{40,64})\s+HEAD$/mu`, the two patterns that read `git ls-remote --symref <url> HEAD`, dropping `$` from either, changing `\s+` to `\s` in either, or dropping the first pattern's `^` can't change behaviour because Git prints HEAD's own lines as `ref: refs/heads/<branch>`, or a commit hash, then one tab and `HEAD`, with nothing after it; its other lines name a ref ending in `/HEAD`, so `refs/` follows the tab, which neither pattern takes either way; and a ref name can't hold the `:` that would put `ref: refs/heads/` anywhere but at the start of a line. Dropping the second pattern's `^` does change it: the pattern then reads a hash out of a branch named like a commit.
- repo-checkout.ts checkoutBaseRepository: changing `fetched.exitCode === 0` to `true`, after fetching a ref or after fetching the remote's HEAD, can't change behaviour because Git empties `FETCH_HEAD` when a fetch starts, before it connects, so after a failed fetch `FETCH_HEAD` names no commit. Checked with Git 2.53 for a ref the remote doesn't have, a HEAD that names a branch the remote doesn't have, an unreachable server and a missing repository.
- repo-checkout.ts checkoutBaseRepository: dropping `.filter(Boolean)` after splitting `git ls-tree -z` output can't change behaviour because the only empty piece is the one after the final NUL, and an empty name never collides with a repository path.
- repo-checkout.ts checkoutBaseRepository: dropping `.filter(Boolean)` after splitting `git for-each-ref` output into lines can't change behaviour because the only empty piece is the one after the final line break, and an empty name starts with neither `refs/remotes/origin/` nor `refs/tags/`, so it is never a branch or a tag.
- repo-checkout.ts checkoutBaseRepository: changing `{ force: true }` to `{}` or `{ force: false }` when removing `FETCH_HEAD` can't change behaviour because the fetch before it always writes `FETCH_HEAD`, empty for an empty repository, so the file is there to remove.

## Folders an operating system makes at the root of a volume (`addVolumeRootExcludes`)

- repo-checkout.ts addVolumeRootExcludes: changing `wanted.length === 0` to `false` can't change behaviour because with no folders to add, no entry is missing, and the function returns before writing anything.

# Git trust of a restored worktree (`core/snapshots/git-trust.ts`)

- git-trust.ts withSnapshotWorktreeTrustedByGit: changing the default `"0"` for a missing `GIT_CONFIG_COUNT` to `""` can't change behaviour because `""` parses as no number, which is treated as zero entries, the same as `"0"`.
- git-trust.ts withSnapshotWorktreeTrustedByGit: changing `count > 0` to `count >= 0` can't change behaviour because a count of zero gives zero existing entries either way.
- git-trust.ts trustSnapshotWorktreeForGit: changing `env[key] !== value` to `true` can't change behaviour because it only writes a variable again with the value it already has.
