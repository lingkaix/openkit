---
status: Accepted
---
# Current core object model

This document is a current-state evidence projection, not a new core design aspect and not design authority. It records the implementation object model at the branch head so later ownership work can compare facts instead of relying on memory. The machine-readable evidence is [object-model.json](object-model.json); `node scripts/check-object-model.mjs` validates the JSON shape and every repository citation and prints ratchet counts. It also compares the writers of each multiple-writer fact, the holds without an exit and each production typed-refusal construction site (file, enclosing operation, class and call) with `scripts/object-model-baseline.json`: writers and holds only shrink, and each refusal site is a floor that a change removes from the baseline only with the replacing owner's passing witness and an independent review.

The object names are the durable record names used by the implementation. Required conceptual objects that span several records are represented by their current owning record and explicit links: Epoch by `nanohost_runtime_targets`, Worker by `worker_backend_sessions`, Worker residency by `sandbox_participants`, native proof by `harness_handles` and continuity by the Thread report, Turn by `control_turns`, execution attempt by `scheduler_execution_attempts`, work slot lineage by `worker_storage_contributors`, Volume by `worker_storage_bindings`, Login/Vault grant by `vault_grants`, and scheduler queue entry by `scheduler_admission_entries`.

The JSON uses fact granularity rather than one entry for every scalar column. A fact is a decision-bearing lifecycle, authority, identity, occupancy, handoff, or lineage field group. Immutable creation fields are separated from mutable lifecycle fields where that distinction is visible in the implementation. Every fact lists its direct SQL or file writers with the convergence module label, operation, and repository line evidence. A writer entry is evidence that the statement contains a write of the fact; it is not a claim that every column in the group is always written by every listed statement.

State machines are recorded in the vocabulary used by the implementation. Some objects use one enum, while others use orthogonal lifecycle, health, drain, cleanup, operation, readiness, or proof fields; those entries use composite state names. If a declared state or transition has no found writer, the JSON says so rather than inventing one. Holds name the waiting condition and the public exit operation where one was found. `exit: null` means no ordinary exit was found in current production evidence; it does not mean the hold is acceptable.

The current ratchet counts are `factsWithMultipleWriters: 22` and `holdsWithoutExit: 4`. The counts are diagnostics. The checker exits nonzero for malformed JSON, malformed citations, missing files or line ranges outside the cited files, and, in repository mode, for a new or removed writer or hold and for a removed or changed refusal site.

The Create outbox and linked consumption belong to O35 and M5. The Host receipt files belong to M8. O31 and M7 pin the Host store on readiness. C4b preserves O17, O18 and O28 exclusions after the exact applied physical fence. S5 owns the covering release for the same attempt and generation. P4 owns the retained storage availability decision.

## Workspace, product and command ownership

M2 owns the live Workspace registry and member writers in `workspace-sharing.ts` and the Workspace product revision writer in `workspace-file-records.ts`. A MOVE reactivation must match the original backup, captured manifest digest and moved-out revision. Registration and scoped deletion keep their original Core transactions. N2 publishes the personal Workspace pointer through its own operation in registration's transaction.

M3 applies the exact admitted Thread and Turn revisions in `control-store-products.ts`, including private observation, Login and MOVE patches. Private portable staging can seed verified empty storage before publication. M5 writes the exact scoped command receipt and prunes expired keys in `command-request-records.ts`. Workspace deletion selects its permanent trigger joins before removing the original M3 recurring children. The existing Core transaction includes the registry decision, child writes and completion receipt.

M7 keys fixed carriage by operation and original request ID and repeats live physical authority at first write. Native RuntimeTarget retirement retains the original target, generation and predecessor fence. The exact applied Core receipt precedes Native settlement. The old physical Epoch is terminal for Vault writer delegation. A distinct successor Epoch must establish its own readiness, and absence proof still requires the exact applied original receipt. M7 revokes the selected run's access tokens or the disabled user's access tokens through `access-token-store.ts` in the caller's existing Core transaction.

O24 uses the canonical `sbxi_<uuidv7>` as its runtime ID. O18 retains the original incarnation in the per-package backend binding before Create contact. O35 keys the original Create from that binding and its payload. O31 projects the current canonical `hepoch_<uuidv7>`. O28 retains the exact attachment generation.

An authenticated successor stop observation reports physical absence for the original O24 incarnation only. M7 verifies the applied O31 Epoch fence. O17, O18 and the affected O28 claim remain held for S5.

## Boundaries

This file does not own object semantics, does not promote implementation details into the abstract core model, and does not authorize product-code changes. It does not replace the conceptual owners indexed by the core README. It excludes external test doubles and does not treat test-only writers as production writers. Citations are current-head evidence and can become stale when code moves; the checker detects missing paths and impossible line ranges but cannot prove semantic completeness.
