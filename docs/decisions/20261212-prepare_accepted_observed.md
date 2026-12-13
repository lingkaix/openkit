---
status: Accepted
id: prepare_accepted_observed
date: "2026-12-12"
level: L1
decider: SUPERVISOR
ruling: SUP-PREPARE-DESIGN-1212
discussion: "prepare-accepted-observed-design.md; SUP-PREPARE-CROSS-STORE-1213; SUP-SPRINT-R4-IMAGE-1213"
supersedes: none
---
# Separate Worker environment acceptance from observation

## Question

What can a caller know before a cold image acquisition or build finishes, including after loss of the HTTP reply or a Core restart?

## Options

- A longer HTTP deadline still loses the result at disconnect and cannot prove which effects ran.
- A new job or queue duplicates the administration Turn, retention and authorization owners.
- The original command receipt can identify the authored candidate and its Turn. A separate authorized read can reconstruct the result without admitting a second command.

## Criteria

Core protocol: command idempotency, immutable Artifact publication and Turn ownership. Preserve one mutation, live authorization, explicit recovery and separate confirmation. Avoid another retained work protocol.

## Choice

Choose the third option. The Workspace commits the receipt first. Its Workspace and request ID name one desired image object in the NanoHost extension. Boot and authorized observation reconcile that object. The in-process tool keeps its caller's Turn. Current authority is required for admission, inspection and publication. A result is not activation.

## Premises

The Workspace and NanoHost extension have separate SQLite writers. The authored Artifact binds the Thread, Turn and exact input. Admitting the same object ID and spec is idempotent; a different spec conflicts. The Host owns execution and reports status. A missing object is not a failed effect.

## Effects

- `docs/core/protocol.md`: command admission, the closed `worker_environment.prepare` metadata exception and its exact nonterminal Turn expiry exception. `docs/core/retained-format-register.json`: Direct Worker environment preparation acceptance, Workspace `idempotency_requests.response_json.credentialRef`. No new SQL column or Host message.
- `docs/core/module-map.json` and `docs/core/module-map.md`, Owners and Ports: Database P74 `SchedulerCredentialRefSchema`, History P75 `resolveCurrentServerWorkActor`, Execution P76 `buildTurnImageObjectInput`, Policy P57 `currentSchedulerAdmissionWorkspaceAuthority`. Retire the corresponding private import fingerprints in `scripts/module-boundary-baseline.json`.
- `packages/app-api-schemas/src/worker-environment-operations.ts` and `worker-environment.ts`: `worker-environment.prepare` HTTP 202 and closed handle. `packages/app-api-schemas/src/turn-operations.ts`: App-only `turn.read` preparation projection. `packages/protocol/src/requests/turn.ts` exports the existing strict projection; no change to the ordinary Turn.
- `apps/nanocore/openapi/app-api.openapi.json`: prepare status and output, Turn read output. `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`: only the settled prepare digest changed against the base. The Turn read extension is additive.
- `scripts/main-sync-api-allowlist.json` and `scripts/storage-access-baseline.json`: re-key the one existing `storage/command-request-records.ts` list query from `a8552c70` to `db4ee812`. It selects the owning database's receipt projection for the exact same enumeration. There is no added call, file, database permission or count.
- `tests/support/golden-path.mjs`: observe the original Turn before confirming activation, with ordinary per-request bounds. Operator and Web clients consume the same result.

## Reasoning

A crash after receipt publication can leave the image object missing. Reconciliation reads the same receipt, verifies A and the current authority, then admits only that missing want. A present object is observed, not sent again. The object owner retains the build input, progress and settlement. A resolved candidate already committed to the original Turn needs only local closeout. No second continuation record, dispatch Item CAS or cross-file transaction is needed.
