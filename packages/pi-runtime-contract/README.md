# Private Pi runtime contract

The [Pi runtime host](../pi-runtime-host/README.md) owns the byte limits and closed vocabularies for its private control channel, the retained session handle codec and the session header decoder. The host and the [Worker Shim](../worker-shim/README.md) import them from `@openkit/pi-runtime-contract`. Each process checks its own input, proves the file and its ancestors, and reports its own errors. This package does not start the host or depend on the Pi SDK.

Run `pnpm --filter @openkit/pi-runtime-contract build` before testing either process. Check changes with `pnpm --filter @openkit/pi-runtime-host test` and `pnpm --filter @openkit/worker-shim test`.
