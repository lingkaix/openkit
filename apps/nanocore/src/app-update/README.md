# App Update

This directory joins the administrator App update operations to the restricted host helper. [App Update Delivery](legacy:docs/specs/20260910-app_update_delivery.md) owns authorization, receipt lifecycle, interruption, and recovery. Public schemas stay in `@openkit/app-api-schemas`; application composition stays with its existing owner.

## Boundaries

- `app-update-operations.ts` enforces the existing model-delivery refusal, records the authorized start handoff, and projects helper observations.
- `app-update-storage.ts` (`observeAppUpdatePreflight`) reads content-free active-work counts. Every open and every closing Worker attempt counts, and so does every running or pending Turn, also an attempt that waits for its Host after a restart. The observation is refused when one Workspace cannot be inspected. This observation is not a product admission barrier.
- `host-request.ts` admits closed helper commands and projects bounded helper envelopes.
- `host-transport.ts` binds a receipt to its admitted transport before returning a preparation result. Later configuration changes apply to new preparations. The running process uses the original transport for start and status, including after an unknown outcome. Receipts from before process start use the launch target. Keep predecessor targets available until inspection completes.
- The transport invokes fixed SSH arguments with pinned host-key verification. A non-zero exit without stdout emits `app_update_helper_exit_before_envelope` in the server log with only the exit code and termination signal. It drains stderr without retaining its contents, so host paths, credentials, and arbitrary process text cannot enter that diagnostic. The public result stays `app_update_unavailable`. A written helper envelope remains the observation, including on a non-zero exit.

## Receipt Inspection

Use the saved request ID to inspect an uncertain update. Status returns `app_update_not_found` only when the issued history proves this deployment never wrote a receipt for that ID, and the message says no receipt was ever created for this request ID. A removed receipt, a lost or truncated issue record, a directory left after an older helper's receipt was deleted, a retained commit-only receipt, a missing receipt after a recorded start handoff, an unreadable or invalid receipt, and a start for an absent ID return `app_update_recovery_required`. Issued history is not limited by the 64 KiB receipt size. At most 1000 receipt files remain the capacity. Status reads require safe deployment configuration and receipt-location validation. A valid retained release receipt stays readable with a stale, missing, or malformed compatibility assessment. Inspect the existing request and host evidence before taking further action.

Prepare, start, and the supervised apply job still require the compatibility assessment. A pre-removal assessment must be re-authored for a release candidate before these operations. The assessment binds the exact current image, published release source, and observed applied migrations; an operator must establish those facts under the existing authorization. Receipt inspection supplies no migration or recovery approval. If the helper or transport is unavailable, use the authorized offline inspection path in the [operations reference](../../../../skills/openkit-ops/references/nanocore-operations.en.md); never infer success or submit another start from missing evidence.

## Verification

Run the focused transport and parser checks with `pnpm --filter @openkit/nanocore exec vitest run src/app-update/host-transport.test.ts src/app-update/host-request.test.ts --maxWorkers=1 --no-file-parallelism`. Run the helper filesystem and host-double suite with `python3 -I -B scripts/docker/app-update-helper.test.py`. These checks do not establish selected-host update success; that evidence requires a separately authorized deployment.

The original authorized-start and returned-handoff Audit stages use the existing Core physical writer and covering FULL acknowledgement. The host is contacted only after the first acknowledgement and the existing current-entry recheck; the returned observation is recorded before public projection. A failed or unknown acknowledgement is not retried, and a completed host effect is not re-authorized during settlement. Core Audit and the host receipt remain separate effect domains.
