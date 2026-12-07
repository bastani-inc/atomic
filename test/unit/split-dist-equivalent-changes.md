# Package split: mutation-testing changes that can't change behaviour

Mutation testing changes one piece of code at a time and checks that some test fails. This file lists, one line each, the
changes to the package split scripts that no test can catch because they can't change what the split writes, with the
reason. Paths are under `packages/coding-agent/scripts/`.

## Startup file groups (`split-dist-names.mjs`)

These read `assignStartupGroups`, which names the startup files (`startup-<owner mask>-<layer>`) and then folds the group
of a one-layer owner mask into the group of the smallest mask that contains it.

- split-dist-names.mjs singleLayerOwnerMask: dropping the `$` from `/^startup-(\d+)-0$/u` can't change behaviour because
  no group name starts with `startup-<mask>-0` and goes on: a startup group's layer is a single digit, and the owner
  suffix that splits other groups is added before any startup group exists.
- split-dist-names.mjs singleLayerOwnerMask: dropping the `^` can't change behaviour because only startup groups contain
  `startup-<digits>-0` at their end: the other group names are fixed words, with at most a `-<mask>` suffix that is
  never `0`.
- split-dist-names.mjs groupOnImportCycle: changing `!bundled.has(dep)` to `false` can't change behaviour because a
  dependency outside the bundle is in no group and imports nothing the cycle search reads, so the edge it adds leads
  nowhere.
- split-dist-names.mjs groupOnImportCycle (the first and the later `?? []` of the search): changing either to
  `["Stryker was here"]` can't change behaviour because that name is no group's file and has no edges, so the search
  visits it once and goes on.
- split-dist-names.mjs foldNestedOwnerMaskGroups (`singleLayerOwnerMask(group) === undefined` to `false`): letting the
  other groups in can't change behaviour. A group without a one-layer mask never folds and is never folded into, since
  the containment test reads its mask as `undefined`. In the sort it compares like a group of one owner, so it only
  reorders the groups of one owner among themselves, and those fold the same way in any order: a group of one owner
  imports only files whose modules need at most that owner, so no other group of one owner can close a cycle through
  it.
- split-dist-names.mjs foldNestedOwnerMaskGroups: changing `members.size < 2` to `false` can't change behaviour
  because with fewer than two groups no group has another to fold into.
- split-dist-names.mjs foldNestedOwnerMaskGroups (`tiersOf`): dropping the `filter`, or making it keep every index,
  can't change behaviour because `tiersOf` is only compared between two groups, and the entries left in keep their
  places, so two groups still match exactly when the same entries load them.
- split-dist-names.mjs foldNestedOwnerMaskGroups (`tiersOf`): changing `-1` to `+1` can't change behaviour because the
  only tier it would confuse is the prewarm entry (index 1), and a module that entry loads goes to a `p1` group, never a
  startup group.
- split-dist-names.mjs foldNestedOwnerMaskGroups (`tiersOf`): changing `index >= 0` to `index > 0` can't change
  behaviour because the only index it drops is the CLI entry (index 0), and a module the CLI loads goes to `p0-cli`,
  never a startup group.
- split-dist-names.mjs foldNestedOwnerMaskGroups (`tiersOf`): changing `join(",")` to `join("")` can't change
  behaviour because the indexes a startup module can have (4 and 7 to 10) still spell each set differently without
  commas: 10 is the only one of two digits, and 1 and 0 never appear alone.
- split-dist-names.mjs foldNestedOwnerMaskGroups (`tiersOf` and `moved`): changing `members.get(group) ?? []` to
  `["Stryker was here"]` can't change behaviour because a group is folded only after `find` checked that both groups
  have members.
- split-dist-names.mjs foldNestedOwnerMaskGroups: changing `target === undefined` to `false` can't change behaviour
  because `tiersOf(undefined)` is empty while every startup group is loaded by main, so the next test skips it anyway.
- split-dist-names.mjs foldNestedOwnerMaskGroups: changing `members.get(target)?.push` to `.push` can't change
  behaviour because `find` only returns a target that has members.
- split-dist-names.mjs foldNestedOwnerMaskGroups: dropping `members.delete(group)` can't change behaviour because only
  a group with fewer owners could pick the folded group as its target, and the sort put every such group before it, so
  each had its turn already.

## Modules a release retired (`split-dist.mjs`)

- split-dist.mjs (retired modules): changing `.modules?.["@bastani/atomic"]` to `.modules["@bastani/atomic"]` can't
  change behaviour because this package's `in-place-update/retired.json` always has `modules`: without it the split
  stops anyway, since 0.10.3 imports modules on demand that were retired.
- split-dist.mjs (retired modules): reading `retired.json` with the encoding `""` instead of `"utf8"` can't change
  behaviour because `readFileSync` then returns a buffer, and `JSON.parse` reads a buffer as its UTF-8 text.
- split-dist.mjs (retired modules): changing `/^dist\//` to `/dist\//` can't change behaviour because every path in
  `retired.json` starts with `dist/`, so the first match is that prefix either way.
- split-dist.mjs (retired modules): changing `atomic.files?.[...]` to `atomic.files[...]` can't change behaviour
  because every release record has `files`: the release tooling writes it with the record.
- split-dist.mjs (retired modules): changing the names of a path no record lists (`?? []`) to
  `["Stryker was here"]` can't change behaviour because a gate exports only names that are identifiers.
- split-dist.mjs (retired modules): dropping the `sort()` of a gate's names can't change behaviour because it only
  orders the gate's `export let` lines, which export the same names in any order.

## Gates (`in-place-update-gate.mjs`)

- in-place-update-gate.mjs retiredGateSource: changing the second comment line to `""` can't change behaviour because
  it is a comment: the gate's code and its first line, which marks the file as the build's, stay the same.
