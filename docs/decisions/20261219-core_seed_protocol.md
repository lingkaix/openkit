---
status: Accepted
id: core_seed_protocol
date: "2026-12-19"
level: L2
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-CORE-SPRINT-OPUS-1219, ENG-ADVISOR-AUTH-1220, SUP-WORKER-DELIVERY-1220
discussion: "Core scope sprint 2026-12-19; plan of record in the Core seed scope decision"
supersedes: none
---

# Reduce the Core Protocol to Its Seed Promises

## Question

Which Core Protocol statements pass the Core keep test, which exact protocol contracts already have a structured owner, and how are the kept statements written so that they explain themselves?

## Options

1. Keep the record family lists, envelope and discovery field sketches, event name lists, Item type lists, delta kind lists, command family lists, scope path forms and evolution table in Core. Rejected: the protocol schema package, the operation catalog and the lifecycle contract already hold this exact content, and a prose copy drifts (the Item type list had already drifted).
2. Move the command-specific receipt rules (start-turn acknowledgement and direct Worker environment preparation) to the NanoCore module guide. Rejected: no boundary contract test names these promises, and a module guide is never the only home of a promise.
3. Keep every promise and every exact contract that has no structured owner, delete restatement, mechanism and history, route exact detail to its structured owner, and mark each checkable promise as an anchor. Chosen.

## Criteria

The keep test and placement table in `docs/core/README.md` ([Core seed scope](20261219-core_seed_scope.md)); Engineering Doctrine D-P6 and D-P7; AGENTS.md DA-1 and DM-1.

## Choice

The Core Protocol keeps its principles, its owned concepts and every promise, expressed as intent, with exact names retained where no structured contract yet owns them, with 133 anchors `A-PRT-1` to `A-PRT-133`. Exact record fields, enum values, event names, envelope fields, the discovery response shape, Item types, delta kinds and their Item type matrix, the entity kind registry, the scope forms and the operation catalog stay with the protocol and API schema packages. Durable Turn and Gate states and transitions stay with the lifecycle contract. Facts that Communication and Fault Tolerance delete because this document covers them are kept here.

## Premises

A-1. The protocol schema package holds the record families, the status enums, the stop reasons, the trigger-source values, the envelope and Server transcript envelope, the event family names, the Item types, the delta kinds with the Item types each admits, the ingress values, the reasoning-effort vocabulary, the error record fields, the discovery response shape, the entity kind registry and derivation namespaces, and the scope forms and URI codec of object references.

A-2. The lifecycle contract holds the durable Turn, Item and Gate states and the Gate transitions of a waiting Turn (`T4` to `T7`, `G_1`, `G_2`).

A-3. The API schema package operation catalog holds the supported commands, their input and output schemas and their acknowledgement status.

A-4. No structured owner holds the public projection of durable Turn states, the capability flag names, the reserved error code namespaces, the closed receipt metadata set or the derivation of the preparation image identity; these stay in Core as exact text, and the fragment lists them as contract gaps.

## Effects

- `A-PRT-61` distinguishes an invalidated request from the expired projection of an approval. `A-PRT-96` retains the requirement to report validation failure. The delivery gap beside `A-PRT-67` identifies current behavior pending implementation of receiver proof.

- `A-PRT-67` resolves the conflicting Worker delivery criteria in favor of receiver read-back on the target Turn. Submission alone cannot distinguish processing from a crash before processing. Work Model is to refer here for this decision.

- The Core term index identifies the three Protocol terms. The convergence inventory cites the Turn and idempotency headings. The Protocol package guide distinguishes reference semantics from the exact grammar.

- Opening, Purpose, Protocol Boundary, Primary Model, Related Docs: merged into the opening owns and does-not-own statements; the Purpose capability list deleted as a restatement of the sections that own each capability; Primary Model deleted as a restatement of Core Concepts; Related Docs deleted (the README term index routes readers).
- Principles: rewritten; the schema source-of-truth statement moved here from Schema Source Of Truth.
- Agent Control Model: launch ID carriage and its absence from public Turn records deleted (worker protocol and protocol schemas); participant state and occupancy deleted (Runtime Model Worker continuity); the rule that a Thread report gives no live execution authority kept as `A-PRT-21`.
- Core Records: record family list deleted (protocol schema); trigger source and Channel kept as one routing sentence; Skill and model reference placement deleted (Workspace resources schema); provider routing deferral deleted as status; runtime configuration moved to does-not-own.
- Status Values: merged into Records; value lists deleted (protocol schema, lifecycle contract); family meanings kept; closed-enum rule kept as `A-PRT-1`.
- Protocol Version: kept as Protocol Version `A-PRT-123` to `A-PRT-125` and Invariants `A-PRT-132`; "accepted spec" reworded to "accepted decision" because the document model has no specifications; concrete version delta routing deleted.
- IDs: kept as `A-PRT-2` to `A-PRT-6`; the UUID digit layout folded into "canonical lowercase text"; registry routing kept as one sentence.
- Scope-Qualified Object References: meaning, refusal and authorization rules kept as `A-PRT-7` to `A-PRT-16`; the scope path forms, object ID forms and raw mount layout deleted (protocol schema object reference codec); the URI text form kept exact because retained fields hold it; the format cutover sentence deleted as history.
- Thread Semantics: kept as `A-PRT-17` to `A-PRT-21`; the retired record shape sentence deleted (DA-1 restatement and history); resume validation deleted (Runtime Model Worker continuity).
- Turn Semantics: kept as `A-PRT-22` to `A-PRT-34`; the queue and admission sentence deleted (Runtime Model Principles and Core Relationship); Gate transition detail merged into Pending Request Semantics `A-PRT-55`; trigger list deleted (protocol schema); the projection inventory and constant placement sentences deleted as status and mechanism; the Core-local workflows moved to the new Core-Local Turns subsection `A-PRT-35` to `A-PRT-38`; Communication Turn Communication Flow facts merged into `A-PRT-25` and `A-PRT-27`.
- Turn Interruption: kept as `A-PRT-39` to `A-PRT-41`.
- Terminal Stream Failures: kept as `A-PRT-42` and `A-PRT-43`; stop reason placement deleted (protocol schema), its meaning kept in `A-PRT-28`.
- Item Semantics: kept as `A-PRT-44` to `A-PRT-48`; Item type list deleted (protocol schema).
- Item Delta Kinds: kept as `A-PRT-49` to `A-PRT-53`; delta coverage list deleted (protocol schema).
- Pending Request Semantics: kept as `A-PRT-54` to `A-PRT-72`, split into Delivery and Pending Request Record subsections.
- Approval Semantics: flow sketch deleted (Pending Request Semantics and lifecycle contract); status meanings kept as definitions; rules kept as `A-PRT-73` to `A-PRT-77`, including the approval invariants.
- User Input Semantics: flow sketch deleted; kept as `A-PRT-78` and `A-PRT-79`, with the Communication rule against a public pause status.
- Artifact Semantics: kept as `A-PRT-80` to `A-PRT-83`, with the Communication Artifact plane rule.
- Event Envelope and Event Families: field sketch and family list deleted (protocol schema); meaning and refusal rules kept as `A-PRT-84` to `A-PRT-89`, with the Communication forward-compatible parser rule.
- Ordering Guarantees: kept as `A-PRT-90`.
- Stream Cursor And Replay: kept as `A-PRT-91` to `A-PRT-99`.
- Commands: command family list deleted (operation catalog); the accepted-owner condition kept as `A-PRT-100`.
- Command Idempotency: kept as `A-PRT-101` to `A-PRT-117`; the required family list deleted (operation catalog); the Communication and Fault Tolerance retry rules merged into `A-PRT-104`; the command-specific rules moved to the Turn Start Acknowledgement and Worker Environment Preparation subsections; the HTTP status and the queue history sentence deleted.
- Capability Discovery: response sketch deleted (protocol schema); flag names kept; rules kept as `A-PRT-118` and `A-PRT-119`; forward-looking flag examples deleted.
- Error Shape: field sketch deleted (protocol schema); namespaces and the two flat command error examples kept where no closed schema defines them; rules kept as `A-PRT-120` to `A-PRT-122`, with the Communication Error Handling rules.
- Invariants: each item kept in its owning section; the identifier and ID-shape invariants deleted (Core Concepts Identifier Semantics); the one non-terminal Turn invariant deleted (Core Concepts Cardinalities, and `A-PRT-111`); the section now holds `A-PRT-132` and the Communication transport invariant `A-PRT-133`.
- Schema Source Of Truth: source-of-truth statement moved to Principles; the protocol package guide now covers discriminated unions, stable discriminator fields, separate named schemas and string timestamps.
- Compatibility and Evolution Rules: merged into Compatibility `A-PRT-126` to `A-PRT-128`; rows that Contract Evolution Change Rules and Extension Namespaces already state deleted.
- Turn Reasoning Effort: kept as `A-PRT-129` to `A-PRT-131`; the acceptance paragraph deleted as a restatement of the three anchors.

## Reasoning

Every deleted line is a field, value or name list that a schema or the operation catalog owns, a lifecycle transition that the lifecycle contract owns, a restatement of Core Concepts, Runtime Model or Contract Evolution, motivation, navigation, status or history. Each kept promise now reads without code, and its anchor lets a contract test name it. The removed history includes the pre-stable format cutover for object references, the retired Workspace record shape and the replaced execution coordination, which DA-1 and Git history cover.
