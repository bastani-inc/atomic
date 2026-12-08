# Intercom broker state stores of 0.10.31 (vendored, unmodified)

The shared pending-ask, lease and outbox stores as release 0.10.31 shipped them. `test/integration/intercom-reply-routes-legacy.test.ts`
opens them beside this version's stores on one database, as a broker of the earlier release would during an upgrade,
and checks that once an upgraded broker opened the database, the earlier release can no longer authorize, record, mark
or settle an ask, take or renew a lease, or queue, claim or settle an outbox row there.

Provenance: tag `0.10.31`, commit `0ee68959c4dd22fe5ca5fd91ef5f1bcaca0e8922`, directory `packages/intercom/broker`.
Every file except `multinode-state-store.ts` is byte for byte that commit's file:

```sh
git archive 0.10.31 packages/intercom/broker/{sql-pending-ask-store,sql-lease-store,sql-outbox-store,database-wake-up-bus,wake-up-bus,sql-add-column,sql-retention,sql-schema}.ts
```

`multinode-state-store.ts` holds only the constants these stores read from that module at run time, with that commit's
values; their other imports from the module are types only.

Do not edit them. Biome ignores `test/fixtures/**`, the root `tsconfig.json` excludes this directory, and the test
loads it by path so it is not type-checked against this version.
