### Fixed

- Subscription usage now waits up to 5 seconds when stamping an account's first-use login id, opening standalone usage storage for `atomic usage` / `getSubscriptionUsage()`, or reading stored figures offline (up from 500 ms and 1 second), preventing first-request observations and offline `/usage` reports from showing as unavailable on busy machines. Online checks cap storage lookup and persistence to leave room for live provider requests, and cancelled credential updates stop waiting on `auth.json.lock` immediately ([#6849](https://github.com/bastani-inc/atomic/issues/6849))
