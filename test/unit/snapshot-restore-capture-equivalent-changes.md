# Changes that can't change behaviour (restore, capture, base images, storage back ends, old-snapshot cleanup)

Mutation testing changes one expression at a time and checks that some test fails. These changes don't make any test
fail because they can't change what the code does; each line says why.

- packages/coding-agent/src/core/resume/blueprint/cache.ts isDefaultSecretPath: changing the replacement for a leading `./` from `""` to any other text can't change behaviour because its only caller passes an absolute, resolved path with the filesystem root removed, which never starts with `./`.
- packages/coding-agent/src/core/resume/blueprint/cache.ts refuseStore: changing `fromFilesystemRoot !== ""` to `true` (or comparing with other text than `""`) can't change behaviour because for an empty path isDefaultSecretPath returns false, so the whole condition is still false.
- packages/coding-agent/src/core/snapshots/turn-end.ts turnEndSupportForWorktree: emptying the `catch` around the quick-copy test (`quickCopy = undefined`) can't change behaviour because `quickCopy` is declared without a value, so it is already undefined when the test throws.
