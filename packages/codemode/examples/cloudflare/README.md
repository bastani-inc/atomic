# Run `@bastani/atomic-codemode` on Cloudflare Workers

This example shows how to run `@bastani/atomic-codemode` on Cloudflare Workers by splitting tool ownership and sandbox execution across two Workers:

- **`sandbox/`:** Deploys `CodemodeSandboxDurableObject` as its own Worker (`atomic-codemode-sandbox`) so untrusted scripts run in a separate isolate.
- **`agent/`:** Hosts a `Session` Durable Object that owns the tools and runs scripts through `RemoteCodemodeSandbox`, keeping tool implementations and state inside `Session` while the sandbox Worker runs the QuickJS VM.

For why the sandbox must be a separate Worker and which Cloudflare limits apply, see [Usage on Cloudflare Workers](https://docs.bastani.ai/libraries/codemode#usage-on-cloudflare-workers).

## Before you begin

Before you run or deploy this example, confirm you have the following:

- Node.js 24.20.0 or later
- A Cloudflare account (required for deployment)

## Run locally

1. Install `@bastani/atomic-codemode` and `wrangler` in both `sandbox/` and `agent/`.
2. From this directory, start both Workers in one local Wrangler session:

   ```sh
   npx wrangler dev -c agent/wrangler.jsonc -c sandbox/wrangler.jsonc
   ```

3. In another terminal, send a test script to confirm the `Session` Durable Object and sandbox Worker communicate:

   ```sh
   curl -X POST http://localhost:8787 \
     --data 'const n = await tools.count({ add: 2 }); text("n=" + n); return n'
   ```

   On the first request, the Worker returns JSON with `"ok": true`, `"value": 2`, and `"output": [{ "type": "text", "text": "n=2" }]` (each later request increments the persisted `Session` counter by `2`).

## Deploy

Deploy the `sandbox` Worker first because the `agent` Worker's service binding references it by name:

```sh
(cd sandbox && npx wrangler deploy)
(cd agent && npx wrangler deploy)
```

Confirm that both deployments finish without errors and print the deployed `agent` Worker URL.
