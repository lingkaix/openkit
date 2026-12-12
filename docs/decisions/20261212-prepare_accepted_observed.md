---
status: Accepted
id: prepare_accepted_observed
date: "2026-12-12"
level: L1
decider: SUPERVISOR
ruling: SUP-PREPARE-DESIGN-1212
discussion: "prepare-accepted-observed-design.md; NanoHost effects off-loop review, change 6"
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

Choose the third option. The original direct preparation owns the continuation. An existing status Item revision admits first dispatch; a crossed boundary permits only original-result recovery. The in-process tool keeps its caller's Turn. The original scheduler credential reference reuses existing current-authority checks. A result is not activation.

## Premises

The authored Artifact commit binds the original Thread and Turn. The Workspace receipt owner and Item revision CAS survive process loss. The runtime-effects owner can receive an original image settlement without issuing that command. A completed dispatch Item alone says nothing about delivery or success.

## Effects

- `docs/core/protocol.md`: command admission, the closed `worker_environment.prepare` metadata exception and its exact nonterminal Turn expiry exception. `docs/core/retained-format-register.json`: Direct Worker environment preparation acceptance, Workspace `idempotency_requests.response_json.credentialRef`. No new SQL column or Host message.
- `docs/core/module-map.json` and `docs/core/module-map.md`, Owners and Ports: Database P74 `SchedulerCredentialRefSchema`, History P75 `resolveCurrentServerWorkActor`, Policy P57 `currentSchedulerAdmissionWorkspaceAuthority`. Retire the corresponding private import fingerprints in `scripts/module-boundary-baseline.json`.
- `packages/app-api-schemas/src/worker-environment-operations.ts` and `worker-environment.ts`: `worker-environment.prepare` HTTP 202 and closed handle. `packages/app-api-schemas/src/turn-operations.ts`: App-only `turn.read` preparation projection. `packages/protocol/src/requests/turn.ts` exports the existing strict projection; no change to the ordinary Turn.
- `apps/nanocore/openapi/app-api.openapi.json`: prepare status and output, Turn read output. `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`: only the settled prepare digest changed against the base. The Turn read extension is additive.
- `scripts/main-sync-api-allowlist.json` and `scripts/storage-access-baseline.json`: re-key the one existing `storage/command-request-records.ts` list query from `a8552c70` to `db4ee812`. It selects the owning database's receipt projection for the exact same enumeration. There is no added call, file, database permission or count.
- `tests/support/golden-path.mjs`: observe the original Turn before confirming activation, with ordinary per-request bounds. Operator and Web clients consume the same result.

## Reasoning

The receipt makes loss of acknowledgement distinguishable from loss of authority. Neither the receipt nor a missing result proves that dispatch never happened. Only an open dispatch Item permits first carriage. The existing image receiver remains responsible for settlement; current access controls disclosure and publication.
