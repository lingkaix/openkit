# Hosts

This directory owns which Hosts may take part, per-target transport readiness and H1 leases, deterministic target placement, the local inventory of remote writers, and what Core orders each Host to keep.

## Entry files

- `nanohost-transport-admission.ts` admits the verified owner of a current credential for this deployment. It uses the same startup identities as `host-fence.ts`. The default owns the configured credential slots. Each additional Host needs separate enrollment.
- `nanohost-transport-readiness.ts` tracks live per-target readiness, physical Epochs, connection generations, and independent per-target H1 leases (`readTargetReadiness`, `listReadyTargets`).
- `nanohost-object-exchange.ts` reconciles desired objects per target, tracks per-target Sync session readiness and pressure tokens (`host:memory`, `host:disk`), and binds each archive read to its original connection. Both peers use [the same revision](nanohost-transport-revision.json).
- For each report, `nanohost-desired-objects-storage-ops.ts` reads the Sandbox state that Execution recorded. In the same write, `desired-object-decide.ts` includes each outstanding stop in the answer to the original Epoch under [the Sandbox stop contract](../../../../docs/core/fault-tolerance.md#exit-of-every-hold).
- `target-placement.ts` owns pure deterministic target selection (`selectPlacementTarget`) by pinned storage affinity, health/pressure, warm shared Sandbox or settled image residence, and load ratio.
- `host-exclusion-evidence.ts` and `host-fence-storage.ts` report local targets, Epochs and outstanding claims through `inspectHostDeploymentWriterExclusion` (`A-FLT-74`). A complete read describes this Data Root. Even a clean local fence cannot exclude a writer absent from the snapshot or prove continuous custody since capture.
- `nanohost-lifecycle.ts` transitions one or many runtime targets across online, unreachable, restart, and fenced states (`listNanoHostRuntimeTargetsOffMain`).

Read the [source guide](../README.md) first.
