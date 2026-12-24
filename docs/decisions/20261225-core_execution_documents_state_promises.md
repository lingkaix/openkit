---
status: Accepted
id: core_execution_documents_state_promises
date: "2026-12-25"
level: L1
decider: Documentation truth sprint primary
ruling: "SUPERVISOR brief docs-truth-sprint-1224: documents agree with the code, and Core states the promise, not the mechanism; RESUME of 2026-12-25 orders the Core documents first"
discussion: "Reading of eleven Core documents about execution, authority and evidence against the lifecycle contract and the tests in the tree"
supersedes: none
---
# The Core documents about execution state promises and name their tests

## Question

138 promises in six Core documents did not name the tests that observe them. Five other documents mixed their rules with mechanism, field lists and repeated text, and the runtime model contradicted the lifecycle contract. How do these documents become a target that a worker can trust?

## Options

- Keep the texts and mark them as partly out of date. Rejected. A worker cannot tell which part to believe.
- Remove every sentence that no test proves. Rejected. A promise that is not yet built is still intent, and only the engineer retires it.
- Name the tests, delete mechanism and repetition, and correct the contradiction toward the structured contract. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P9, D-P11 and D-P12; the Keep Test, the placement table and the Aspect File Standard of `docs/core/README.md`; `AGENTS.md` DM-1 and DM-4.

## Choice

A create or a delete of one Sandbox whose result is not proved holds that Sandbox only. The transition S10 of the lifecycle contract and the promises A-SBX-43, A-SBX-78, A-FLT-37 and A-FLT-53 already said so, while the runtime model ended the whole Host Epoch. The runtime model now says the same as they do. A proved fault of the shared parts of the Host still ends the Epoch. The sentence that ended the Epoch when the stop of a Sandbox could not start in time contradicted the same rule and is replaced: a stop of the Sandbox ends a read of its files. This changes one statement that `docs/decisions/20261223-turn_and_sandbox_end_separately.md` introduced.

The code of the Host does not follow this rule yet, because it followed the earlier text. This is an open gap of the product, not of the rule. `apps/nanohost/src/workers/sandbox_worker.rs` ends the Epoch when the create of one Sandbox has no usable result, and `apps/nanohost/src/exec_core/host_control.rs` ends it when a stop waits too long for its start. `apps/nanohost/README.md` describes that behaviour and changes together with the code.

Each of the 138 promises names the cases that observe it. "review" stays where these cases do not cover the whole promise. No text and no tier of a numbered promise changes.

Sections for implementation notes, lists of related documents, example lists, field lists that a schema owns, and transition text about a cutover are removed. The rules in them that a replacement implementation must keep stay, in plain words. The rule that a proved close can release a native login leaves the runtime model, because A-SBX-45 owns it.

## Premises

1. The lifecycle contract is the single authority for the states and exits of a Sandbox and of a Host.
2. Each named file and case exists, and its assertions were read against the promise.
3. The operation `knowledge.notebook-workspace.update` has no definition in the tree.

## Effects

- `docs/core/policy.md`, the enforcer list of 34 promises: A-POL-20, A-POL-23, A-POL-24, A-POL-25, A-POL-26, A-POL-27, A-POL-28, A-POL-30, A-POL-31, A-POL-33, A-POL-34, A-POL-35, A-POL-39, A-POL-52, A-POL-53, A-POL-54, A-POL-55, A-POL-56, A-POL-59, A-POL-60, A-POL-62, A-POL-74, A-POL-76, A-POL-77, A-POL-78, A-POL-79, A-POL-80, A-POL-89, A-POL-104, A-POL-107, A-POL-110, A-POL-116, A-POL-118, A-POL-119.
- `docs/core/vault.md`, the enforcer list of 21 promises: A-VLT-3, A-VLT-6, A-VLT-7, A-VLT-8, A-VLT-9, A-VLT-10, A-VLT-11, A-VLT-12, A-VLT-13, A-VLT-14, A-VLT-15, A-VLT-16, A-VLT-17, A-VLT-19, A-VLT-20, A-VLT-21, A-VLT-22, A-VLT-24, A-VLT-26, A-VLT-27, A-VLT-28.
- `docs/core/sandbox.md`, the enforcer list of 7 promises: A-SBX-7, A-SBX-19, A-SBX-32, A-SBX-42, A-SBX-46, A-SBX-48, A-SBX-78.
- `docs/core/storage.md`, the enforcer list of 31 promises: A-STO-1, A-STO-7, A-STO-8, A-STO-10, A-STO-11, A-STO-12, A-STO-14, A-STO-16, A-STO-18, A-STO-19, A-STO-20, A-STO-21, A-STO-22, A-STO-24, A-STO-25, A-STO-30, A-STO-34, A-STO-37, A-STO-43, A-STO-44, A-STO-48, A-STO-61, A-STO-90, A-STO-92, A-STO-95, A-STO-98, A-STO-99, A-STO-100, A-STO-101, A-STO-119, A-STO-120.
- `docs/core/identity.md`, the enforcer list of 18 promises: A-IDN-1, A-IDN-2, A-IDN-5, A-IDN-6, A-IDN-7, A-IDN-8, A-IDN-10, A-IDN-13, A-IDN-18, A-IDN-19, A-IDN-20, A-IDN-22, A-IDN-24, A-IDN-25, A-IDN-26, A-IDN-27, A-IDN-28, A-IDN-29.
- `docs/core/fault-tolerance.md`, the enforcer list of 27 promises: A-FLT-1, A-FLT-2, A-FLT-14, A-FLT-16, A-FLT-28, A-FLT-30, A-FLT-47, A-FLT-50, A-FLT-52, A-FLT-57, A-FLT-58, A-FLT-59, A-FLT-60, A-FLT-62, A-FLT-64, A-FLT-66, A-FLT-68, A-FLT-69, A-FLT-71, A-FLT-75, A-FLT-76, A-FLT-80, A-FLT-82, A-FLT-85, A-FLT-87, A-FLT-91, A-FLT-93.
- `docs/core/runtime-model.md`: "Worker continuity", "Runtime Placement Boundaries", "Environment Provider And Worker Shim", "Turn Closeout And Sandbox Release", "Execution-Substrate Lifecycle" item 5, "Runtime Setup" and the invariant about an unproved create or delete.
- `docs/core/mediation.md`: "Operation", "Enforcement Points", "Capability Mediation Boundary", "Capability Call", "Relationship To Items", "Gateway Projection", "Routing", "Internal Role Tool Identity And Admission" (the exception for the removed notebook operation is deleted), "Transformer Pipeline", "Rate Limits And Budgets", "Governed Repair Calls" (the release label is removed), and the list of related documents.
- `docs/core/evidence.md`: "Audit Principles", "Audit Producers", "AuditEvent", "Audit Data Safety", "Audit Source Of Truth", "Metering Canonical Terms", "Usage Metering", the notes on realization and the lists of related documents.
- `docs/core/agent-supply.md`: "Purpose", "Scope", "AgentCatalog", "AgentCatalogEntry", "AgentManifest", "AgentProfile", "Capability Catalog Areas", "Readiness", "Workspace Repository Supply" and the list of related documents.
- `docs/core/security.md`: the list of related documents and the notes on realization.

## Reasoning

Two owners that disagree cost more than a missing sentence, because each reader picks one of them. The structured contract and four numbered promises agree with each other, so the prose that stood alone was the error.
