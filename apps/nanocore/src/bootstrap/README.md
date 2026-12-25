# Bootstrap

This directory owns the start and the end of the NanoCore process: boot phases, the data-root lock, boot policy checks, Vault readiness, listeners, readiness, the shutdown deadline and the boot Audit records.

## Order

`../index.ts` runs the process in this order. A failure in a critical phase stops the start before any listener opens.

1. Admit the data root, read the configuration and take the instance lock.
2. Prepare the databases with `../storage/boot-preparation.ts`. This is the only database work on the Main thread. It runs before the storage worker starts.
3. Load the policy kernel, open the Vault and ensure the local person.
4. Compose the owner modules with `../composition/compose.ts` and run the `recover()` step of each module.
5. Open the listeners, then run the `start()` step of each module. While modules are starting, `/health` and `/api/health` answer `503` with `{"status":"starting","service":"nanocore"}`, mutating product work returns `503` with error code `product_work_unavailable`, and `diagnostics.app` reports `startup.in_progress` on `subsystems.scheduler` with `acceptingProductWork: false`; once every module `start()` returns, health answers `200` (`ok`) and product work opens.

Shutdown closes the listeners, stops the modules, locks the Vault, writes the Audit record, closes the storage worker and releases the lock. A deadline ends the process when one of these steps does not finish.

## Boundaries

- A damaged Core database stops the start. A damaged Workspace or User database is refused in `readiness.ts` and the others are served.
- The instance lock uses `flock` on the `server/runtime` directory, so the kernel releases it when the process ends.
- Request handling, authentication and the setup token belong outside this directory.

## Verification

`core-start-and-stop.test.ts` proves start, stop and lock ownership on the compiled process. Run it with the other tests of this directory, then the package gates in the [NanoCore source guide](../README.md).
