---
status: Accepted
---
# Contract Evolution Model

This document owns how OpenKit classifies contract stability, promotes contract surfaces, evolves breaking contracts, and judges implementations against the promoted core model.

This document does not own core-document authoring rules, canonical object definitions, protocol record semantics, transport behavior, storage layout, App API endpoints, the current release baseline, or implementation migration plans.

## Purpose

OpenKit needs durable product truth without turning every user-facing projection into a long-lived compatibility promise.

This model separates how long a contract must remain meaningful from the mechanism used to stabilize that contract. It lets Core semantics, persisted data, authority boundaries, and portable records mature deliberately while release-coupled APIs, clients, Skills, and user interfaces continue to evolve together.

## Principles

- Stability is an explicit property of a contract surface, not a consequence of being public, typed, documented, or implemented.
- Compatibility obligations rest on retained data. From the first stable release, retained canonical data and authored configuration stay usable while features and implementation change, as Retained Data Continuity below states. First-party surfaces that ship with each release carry no compatibility obligation unless a separately accepted contract creates one, so refactoring deletes obsolete implementation instead of adding compatibility layers, deprecated shims, or dual writes.
- Durable does not mean immutable. A durable contract may change through an explicit design, version transition, data migration when needed, and matching verification.
- Release-coupled surfaces may break between coordinated OpenKit releases without deprecation windows, aliases, or compatibility adapters.
- Experimental and private shapes must not become authority-bearing or persistent dependencies by accident.
- Product projections must preserve promoted Core meaning without becoming the owner of that meaning.
- Unknown semantics that affect authority, safety, retention, billing, or security must fail closed, as must an extension that changes how a core field is read. Closed Core, Open Extension below states that rule.
- Settled mechanisms stay stable, and extension stays open under Closed Core, Open Extension below. Deleting obsolete implementation does not license rewriting a settled mechanism, and it does not conflict with a reader ignoring an unknown additive extension. The reason settled mechanisms stay stable is recorded in [Settled Mechanisms Stay Stable And Extension Stays Open](legacy:docs/decisions/20260924-stable_mechanisms_open_extension.md). The data-continuity rule it qualifies is recorded in [Pre-Stable Data Continuity](legacy:docs/decisions/20261014-pre_stable_data_continuity.md). The closed-core ruling is recorded in [Closed Core, Open Extension](legacy:docs/decisions/20260930-closed_core_open_extension.md).

## Closed Core, Open Extension

Every owned data shape separates a closed core from an open extension. The shapes are storage records and file formats, directory layouts, configuration, and interface and protocol messages. The ruling is recorded in [Closed Core, Open Extension](legacy:docs/decisions/20260930-closed_core_open_extension.md).

A shape that instructs its receiver to perform an effect or carries authority is authority-bearing and MUST refuse unknown fields; a descriptive shape MUST ignore unknown keys outside its closed core ([Open Extension Partition](legacy:docs/decisions/20261005-open_extension_partition.md)).

Each core field's values are a closed set with one owner. An unknown core value fails closed at admission and is never coerced, defaulted, or passed on.

Everything outside the core is open. A reader ignores unknown additive fields, members, files, and entries without an owner first declaring a tolerant location. Ignoring means the reader does not act on the content. Ignored content from a producer outside the reader's trust boundary is not persisted, forwarded, or displayed unless its owner defines that use. Hand-Written Configuration below adds a warning for an unknown key in operator- or user-authored configuration, and that warning does not apply the key.

An extension that changes how a core field is read, or that carries authority or security meaning, is not safely ignorable. Its owner MUST mark it required through the shape's required-feature or equivalent contract gate. A reader that does not understand a required extension MUST fail closed. The rule governs data shapes and their readers. It does not authorize a code extension point before a second variant exists.

## Canonical Terms

`Contract surface` means a named set of semantics, schemas, persisted records, operations, events, manifests, identifiers, or validation behavior that a consumer may depend on.

`Stability class` means the intended lifetime and change discipline of a contract surface.

`Stabilization mechanism` means the concrete method used to preserve and verify a contract, such as an owning document, schema version, conformance fixture, migration, required feature, or exact release identity.

`Current contract` means the accepted contract for the current OpenKit release and every durable contract it consumes.

`Contract evolution` means changing a current contract through the documentation, schema, implementation, migration, and verification required by its stability class and contract kind.

`Breaking change` means a change that removes, renames, tightens, or reinterprets a field, enum value, operation, event, stored shape, capability, authority rule, or validation rule that a supported consumer could depend on.

`Compatibility shim` means code or schema behavior that accepts an obsolete shape only to preserve an old client, old data shape, old alias, or old route after the current contract has moved on.

`Promotion` means intentionally moving a surface into a stronger stability class after its owner, boundaries, verification, and change mechanism are defined.

`Conformance` means an implementation, projection, adapter, or package preserves the OpenKit contracts it claims to support.

`Conformance fixture` means a machine-readable example used to prove that schemas, parsers, generated projections, and implementation behavior agree with a named contract version.

`Required feature` means a declared capability or semantic requirement that a reader must understand before it can safely process a record, manifest, or storage family.

## Two-Axis Stability Model

Every intentional contract surface is classified on two independent axes:

1. A stability class states how long consumers may depend on its meaning.
2. A stabilization mechanism states how that meaning is represented, changed, and verified.

A schema is not automatically durable, and a durable semantic contract does not require one universal schema mechanism. The owning baseline or aspect must state both axes when the classification is not obvious from the defaults in this document.

## Stability Classes

| Class | Consumer promise | Breaking-change rule |
| --- | --- | --- |
| `Durable` | Meaning remains coherent across ordinary OpenKit releases and persisted or portable history remains processable. | Requires an accepted design, explicit version or feature transition where applicable, migration for affected persisted truth, and matching conformance evidence. No compatibility layer, deprecated shim, or dual write is added, except to satisfy a separately accepted contract obligation. A bounded accepted one-way migration is not a shim. |
| `Release-coupled` | Supported components work only as one exact OpenKit release set. Cross-release compatibility is not promised. | May break in the next coordinated release when all first-party producers and consumers change together, old shapes are removed, and version mismatch fails with a typed diagnostic. |
| `Experimental` | The surface is available for bounded learning and may change or disappear without migration or deprecation. | May break or be removed, but must remain visibly marked and must not carry authority or become the only representation of durable product truth. |
| `Private` | The surface is an implementation detail with no consumer contract. | May change freely inside its owner, but boundary checks must prevent it from leaking into durable, release-coupled, persisted, exported, or user-visible contracts. |

`Durable` is the only class that promises cross-release semantic continuity. `Release-coupled` promises same-release correctness, not a support window. `Experimental` is an intentional learning surface. `Private` is the default for implementation details that have not been deliberately exposed.

## Default Classification

- Accepted Core semantics and invariants are `Durable`.
- From the first stable release, retained canonical data and authored configuration are `Durable` representations under Retained Data Continuity below. Portable formats, authority boundaries, and cross-release protocol families are `Durable` only when an owning document or accepted baseline explicitly identifies them and defines their evolution mechanism.
- App APIs, generated API projections, first-party clients, bundled CLIs, unified Skills, Web projections, and other presentation or operation surfaces are `Release-coupled` by default.
- Operation semantic contracts stay `Release-coupled` until the launch boundary in Operation Semantic Promise. At the launch boundary, settled operation semantic contracts become `Durable`, with Operation Semantic Promise as their evolution rule; their transport, packaging and user-interface projections remain at their existing stability classes.
- A surface explicitly labeled experimental is `Experimental` until promotion.
- Package layout, database engine details, provider-native payloads, adapter-native events, backend handles, local paths, process commands, caches, and diagnostics internals are `Private` unless deliberately promoted.
- A surface without an intentional owner and classification must not be treated as a contract merely because a consumer can currently observe it.

## Retained Data Continuity

OpenKit's data-continuity obligation starts with the first stable release, `v0.1.0`. Before that release, a change MAY reset deployment data instead of migrating it. A prerelease does not start the obligation. Teams MUST already design owned shapes for stable storage and file formats and safe retention and reading after release. Closed Core, Open Extension applies now. [Pre-Stable Data Continuity](legacy:docs/decisions/20261014-pre_stable_data_continuity.md) records the engineer's interpretation of root AGENTS.md clauses NONNEG-001 and COMPAT-001 for versions before `v0.1.0`. This rule applies that interpretation. NONNEG-001 remains unchanged. COMPAT-001 removes duplicated text and cites the decision for timing; its conditional carry-forward instruction retains the accepted migration rule.

The [Control Kernel and Service Storage decision](legacy:docs/decisions/20261120-control_kernel_and_service_storage.md#baseline-and-cutover) authorizes one exception to continuity. The storage cutover verifies a cold archive and reinstalls on a fresh root. At v0.2.0 release each journal contains one frozen baseline and OpenKit-owned retained version tags start at 1. Subsequent owner migrations follow their normal update rules. External protocol version owners retain their existing authority. The v0.2.0 binary MUST refuse roots without its baseline identity, and the in-platform updater MUST refuse the 0.1.x to 0.2.0 transition. Rollback MUST restore the predecessor image and verified whole-root archive as a pair with its protected bindings. Ordinary carried-forward continuity applies after this cutover.

The [v0.2.0 In-Place Breaking Changes decision](legacy:docs/decisions/20261129-v020_in_place_breaking_changes.md) authorizes v0.2.0 as an explicit reset for dev, a1 and a2 only. For those deployments, v0.2.0 MUST be installed fresh without retained 0.1 data. v0.2.0 MUST NOT include a reader for 0.1 retained data, a migration path from 0.1, or a general user reset procedure. The v0.2.0 in-place window ends at the v0.2.0 tag. Inside that window, a settled App API operation MAY change in place. The breaking list is the `### Breaking operation changes` section under `## Changes since the previous candidate` in `release-notes/v0.2.0.md`, not a separate file. Each such landing MUST replace the recorded digest and add one line for that change to the breaking list. The line MUST use the form ``- `operation id` `old digest` → `new digest` — non-empty reason``.

If a release cannot read the previous release's retained data, its release record and operator procedure MUST state that limit. An explicit operator reset MUST preserve the protected deployment accounts under their deployment-operation owner. Startup MUST NOT reset data automatically. The reset permission does not waive authorization, effect-domain fencing, credential handling, or other safety baseline rules.

From `v0.1.0`, retained canonical data and authored configuration are `Durable` representations. Their processing contract keeps them usable while features, implementation, and projections change. The owning implementation may remain `Private`. App API responses and execution contracts delivered to Workers remain `Release-coupled` unless separately promoted. Core semantics remain Durable; the pre-stable reset permission changes no semantic owner.

- Retained canonical data includes file-backed records, persisted protocol records, retained evidence, and SQLite source-of-truth records. Retained evidence includes non-authorizing and diagnostic evidence. The obligation starts at `v0.1.0` for all of them.
- Once the obligation applies, changes MUST extend retained formats additively or carry them forward through an accepted one-way migration. A temporary migration path requires that accepted design. Permanent legacy readers and dual writes are forbidden. Removing retained data requires an explicit data-retirement decision.
- Readers ignore unknown additive content outside the closed core. Generated configuration, execution contracts, and record schemas follow Closed Core, Open Extension. Unknown core values and unsupported required or authority-bearing semantics fail closed.
- Opaque Worker volumes, native agent history, and retained images follow the same continuity start condition under Core Storage, without an OpenKit format promise. Rebuildable derivatives, caches, disposable diagnostics, and operational telemetry keep their owners' classifications.
- Completed cutovers stand. After v0.1.0 the sole authorized reset is the v0.2.0 fresh-root cutover for dev, a1 and a2 described above. All other stable-release updates follow retained-data continuity. Retention holds, revocation, authorization, and unresolved effects remain binding during a reset. A reset is not boot-time rewriting, migration failure recovery, an external-effect replay, or permission to widen an existing automated update grant.

### Retained Records And Views

From the v0.2.0 baseline, one test decides whether a stored record of the execution environment is retained. [Fault Tolerance](fault-tolerance.md#planes) owns the two planes that the test uses. [Long-Running Sandbox And Worker Layer](legacy:docs/decisions/20261126-long_running_sandbox_and_worker_layer.md) records the decision.

1. The meaning of an identifier, a hash input, a key input, a proof value and a receipt value is final at the v0.2.0 baseline.
2. Every record of the Decision Plane is retained: a decision with its desired state, its draining state and its latches; an exclusion claim; an effect; a receipt. Each reference that recovery follows after a lifetime ended is retained too: a join to a previous execution-substrate epoch, an open operation key, a fingerprint, an attachment generation. A retained record changes only by an additive forward migration.
3. A record of the Observation Plane is a view: observed state, readiness, heartbeat, counts, the capacity view, and private runtime directories of a Host. The test for a view is this: when every such record is dropped at any moment, the result is a new report and never a decision. A release MAY drop views when it opens a root. A private runtime directory is dropped only after its writer is fenced.
4. An observation that a decision cites as its proof is retained with that decision.
5. For a record in doubt, name its last durable reader. A reader that runs after the lifetime of the writer ended makes the record retained. The lifetime of an execution-substrate epoch is not an exemption: recovery reads records of a previous epoch.
6. A reader of a retained record handles several rows where the model allows several units. A limit on the number of units is configuration and is not part of a format.

## Operation Semantic Promise

Before the launch boundary, an operation's semantic contract is `Release-coupled` and may change with the coordinated release under the release-coupled rules in this document. The launch boundary is publication of the first stable `v0.1.0` release. Publication starts the promise below. [Operation Definition Rulings](legacy:docs/decisions/20261002-operation_definition_rulings.md) records the original promise.

Every shipped operation definition MUST carry a `stability` marker: `settled`, `release-coupled`, or `experimental`. Discovery MUST expose that marker. Classify operations by these rules:

- `settled`: any actual retained authored reference, delivered-Skill dependency, or accepted real-use invocation qualifies the operation. Concrete bindings include user-authored bindings. A schema that could name any operation is not an actual reference. A delivered Skill must depend on the operation; a literal id alone does not prove that dependency. Inventory dynamic discovery dependencies; unknown evidence stays unknown.
- `release-coupled`: everything else that first-party clients or runtime discovery need, including authority-bearing operations such as bootstrap and administration. These operations require exact release identity, same-release conformance and typed mismatch failure. Their retained outputs and bindings keep their own continuity.
- `experimental`: unsettled non-authority features.

Only features deliberately not shipped may be excluded from discovery and dispatch. The marker is release metadata; the existing semantic promise starts at publication, independently of each retained format's marker.

Except for a settled App API operation inside the v0.2.0 in-place window, a settled operation's semantic contract is frozen after that boundary. The frozen contract is the operation's input and output meaning, its effects, and its declared authority requirements. At the launch boundary, settled operation semantic contracts become `Durable`, with Operation Semantic Promise as their evolution rule; their transport, packaging and user-interface projections remain at their existing stability classes. This promise is that evolution rule. Transport placement, packaging, and user-interface details are not frozen by this promise and stay with their owners at their existing stability class. Outside that exception, a settled operation is not modified in place. Outside that exception, a later release may only add an operation, deprecate an operation, or retire an operation, and an operation id is never reused. Deprecation keeps that same operation invocable under its existing semantic contract, may name an optional replacement, and does not redirect the call or add a second shape. Retirement in a later release removes the operation from discovery and execution, and a call fails with a typed error rather than through a compatibility adapter. An implementation repair that restores the accepted semantic contract is not a new meaning. Current policy, resource state, revocation, and effect preconditions may still deny an unchanged operation.

Retained Data Continuity applies at its stated release boundary. An operation change alone does not authorize discarding retained records or captured bindings. Retained bindings and records follow Retained Data Continuity, including its single named v0.2.0 exception. Deprecation and retirement, stated above, remain release decisions. Blocking is a deployment decision and is not a change to the operation definition. An operation the deployment cannot support is an availability condition its owner already reports, and that condition is not policy. An owner's or administrator's choice to keep users from an operation is a permission, deferred to the Policy Kernel implementation and later user-configurable. This document does not define that permission. The architecture keeps room for it by making the canonical operation id usable as a policy resource and by admitting every invocation once through its primary policy operation, and this document does not own those mechanisms.

The release-coupled break rule in Principles still applies to operation semantic contracts before the launch boundary. It still applies to transport, packaging, and user-interface surfaces after that boundary.

## Stabilization Mechanisms

| Contract kind | Required stabilization mechanism |
| --- | --- |
| Core semantics and lifecycle invariants | One canonical Core owner, normative invariants, explicit promotion, and conformance coverage at every claimed projection. |
| Durable protocol or schema family | Explicit version identity, strict schemas as the source of truth for the known core, generated schema drift checks where applicable, valid and invalid fixtures, and capability or required-feature discovery for an extension that changes how a core field is read or carries authority or security meaning. Readers do not reject unknown additive content. |
| Persisted data and storage ownership | Schema or layout version, source-of-truth declaration, and recovery behavior. Retained Data Continuity determines when breaking changes require a one-way migration, migration report, and continuity verification, or permit an explicit pre-stable reset. |
| Export and portable manifests | Format version, exact inventory and integrity validation, required-feature handling, and import fixtures and explicit identity or authority rebinding rules for any import an owner accepts. Lossless re-import into OpenKit is not an export requirement ([decision](legacy:docs/decisions/20260928-goal_freeze_and_export_backup_boundary.md)). |
| Backup and restore | A mechanism separate from export: consistency and integrity validation, restore round-trip tests, identity handling, and recovery behavior for retained data. |
| Identity, permission, vault, audit, retention, or other authority-bearing semantics | Strict validation, deny-by-default behavior, required-feature or minimum-contract gating for new authority, redaction, durable attribution, and fail-closed handling for unsupported semantics. |
| Release-coupled operation and presentation surfaces | One source of truth, exact contract identity or digest, same-release contract coverage, typed incompatibility, and removal of superseded aliases or parallel shapes. |
| Experimental surfaces | Visible experimental marker, bounded owner and purpose, no authority-bearing use, no exclusive ownership of durable truth, and an explicit promotion or removal decision before release. |
| Private implementation surfaces | Cohesive local ownership and boundary tests that prevent accidental projection into supported contracts. |

## Promotion Rules

A surface may be promoted only when all of the following are true:

- its owner and non-owner boundaries are explicit
- its intended consumers and stability class are explicit
- its semantic invariants are settled
- its schema, version, feature, migration, or release-identity mechanism is defined as applicable
- its valid, invalid, mismatch, and failure behavior is verifiable
- for each owned data shape, its closed core and open extension are explicit, and an unknown core value fails closed at admission
- authority-bearing unknowns fail closed
- all existing first-party projections agree with the promoted meaning or are explicitly outside the claim

Promotion from `Experimental` or `Private` is a contract change. Existing accidental consumers do not force promotion and do not create a compatibility obligation.

## Demotion And Removal

- A `Durable` surface may be removed or reinterpreted only through an accepted design and a versioned transition that preserves or explicitly migrates affected durable truth.
- A `Release-coupled` surface may be replaced in the next coordinated release without a deprecation period, but old producers, consumers, aliases, routes, schemas, and tests must be removed together.
- An `Experimental` surface may be removed directly after its bounded evidence and any accepted conclusions are retained.
- A `Private` surface may be changed or deleted inside its owner without a contract process.
- A surface must not be relabeled to a weaker class merely to avoid an applicable migration or verification obligation. The accepted pre-stable reset boundary does not demote Core semantics.

After the launch boundary, replacement of a settled operation's semantic contract follows Operation Semantic Promise. The release-coupled demotion rule still applies before that boundary, and it still applies to transport, packaging, and user-interface surfaces.

## Boundaries And Non-Goals

This document owns stability classes, stabilization mechanisms, retained data continuity, the closed core and open extension of every owned data shape, promotion and demotion rules, strictness expectations, conformance dimensions, the lifecycle of breaking changes, and the post-launch operation semantic promise.

This document does not classify the current release's individual contract families. A baseline specification owns that inventory because implementation readiness and current scope change more frequently than Core doctrine.

This document does not define the canonical meaning of `Workspace`, `Thread`, `Turn`, `Item`, protocol envelopes, storage records, permission decisions, capability calls, usage records, audit events, knowledge records, or deployment shapes.

This document does not require migration shims for old data. A one-time migration preserves durable truth without keeping an obsolete runtime reader.

This document does not create a compatibility promise for independently versioned third-party clients. Such a promise requires a separately accepted support policy and an explicit promotion of the relevant API surface.

This document does not promote transport placement, packaging, or user-interface details into the operation semantic promise, and that promise does not change Retained Data Continuity. It does not define the blocking permission or an availability report. Blocking remains the deployment decision stated in Operation Semantic Promise. An operation the deployment cannot support is an availability condition its owner already reports, and an owner's or administrator's choice to keep users from an operation is a permission deferred to the Policy Kernel. Neither case changes the operation definition.

## Invariants

- Every supported surface MUST follow its declared stability class and stabilization mechanism.
- Refactoring MUST remove obsolete implementations rather than add compatibility layers, deprecated shims, or dual writes. A breaking change to retained data MUST follow Retained Data Continuity, including its stable-release boundary and explicit pre-stable reset conditions. A temporary migration path exists only when the accepted design defines one. Any transition that a separately accepted contract requires MUST follow that contract's lifecycle; it is not an exception for preserving obsolete code.
- Product projections, App APIs, adapters, storage layers, runtime bridges, Skills, CLIs, and UI read models MUST NOT redefine Core concepts they only project.
- Implementation-private payloads, native runtime logs, provider-native events, backend diagnostics, launch commands, absolute local paths, and environment variables MUST NOT become supported contracts by accident.
- Newly introduced external dependencies MUST use official unmodified releases. Missing stock capability MUST be handled through a bounded local guard, upstream change, or design reconsideration rather than a dependency fork, patch, or monkey-patch; previously authorized vendor snapshots retain their existing governed status.
- Any change to a promoted aspect MUST update the owning document, matching schemas or fixtures, affected migrations, and the implementation tests that enforce the behavior.
- A reader MUST ignore unknown additive fields, members, files, and entries outside the closed core and MUST NOT require a tolerant location before doing so. A writer SHOULD preserve those fields when it rewrites the same canonical record. An unknown core value MUST fail closed at admission and MUST NOT be coerced, defaulted, or passed on. An extension that changes how a core field is read, or that carries authority or security meaning, MUST be marked required by its owner, and a reader that does not understand it MUST fail closed rather than ignore or infer it. Ignored content from a producer outside the reader's trust boundary MUST NOT be persisted, forwarded, or displayed unless its owner defines that use.
- Release-coupled consumers MUST fail with a typed incompatibility instead of guessing across an unknown contract identity.
- Before the launch boundary, an operation semantic contract MUST remain `Release-coupled`. At the launch boundary, a settled operation semantic contract MUST become `Durable`, with Operation Semantic Promise as its evolution rule, and its transport, packaging, and user-interface projections MUST remain at their existing stability classes. After that boundary, a settled operation's semantic contract MUST change only by addition, deprecation, or retirement, except that before the v0.2.0 tag a settled App API operation MAY keep its id and change its digest in place when the `### Breaking operation changes` section of `release-notes/v0.2.0.md` lists the exact old digest, the new digest, and a reason. An operation id MUST NOT be reused, and the freeze MUST cover input and output meaning, effects, and declared authority requirements. Retained records and captured bindings MUST follow Retained Data Continuity at its stated release boundary, including when an operation changes before launch.

## Conformance Dimensions

`Core model conformance` means an implementation preserves the Core object boundaries, naming rules, ownership hierarchy, and contract-evolution rules.

`Protocol conformance` means an implementation preserves the claimed protocol version, IDs, request IDs, event envelopes, error shapes, ordering rules, item lifecycle, and schema rules.

`Product projection conformance` means an App API, client, Skill, CLI, UI, adapter, storage layer, or external bridge projects the Core model without redefining it.

`Boundary conformance` means an implementation does not expose private runtime config, provider state, OAuth state, diagnostics, backend paths, worker-private handles, launch commands, or environment variables as promoted Core contracts.

Conformance dimensions describe what is being verified. They are not stability levels and must not be used as substitutes for `Durable`, `Release-coupled`, `Experimental`, or `Private`.

## Partial Conformance

An implementation may claim conformance only for the contract families it actually supports.

Deferring implementation does not permit redefining a promoted concept, using conflicting names, emitting shapes that block later implementation, or claiming a complete surface when required producers or enforcement points are absent.

## Schema And Fixture Conformance

Strict schemas are the source of truth for the known core of protocol and release-coupled payloads. Readers do not reject unknown additive content; they ignore it under Closed Core, Open Extension. Forward-compatible live stream readers may preserve unknown optional event or payload families, and fixtures for known records, commands, and events must continue to use strict schemas for that known core.

Conformance coverage should include, where relevant:

- IDs, timestamps, and request correlation
- event envelope shape and stream ordering
- item lifecycle and item-delta compatibility
- valid and invalid schema examples
- exact contract or protocol identity
- additive optional field handling, including that readers ignore unknown additive content and do not reject it
- unsupported required-feature handling
- unknown core values failing closed without coercion, defaulting, or passing on
- authority-bearing fail-closed behavior
- export boundaries for private schemas
- migration and data-continuity evidence for durable persisted changes

Every fixture file that targets a versioned family MUST identify the version or contract identity it targets.

## Change Rules

| Change | Rule |
| --- | --- |
| Add optional descriptive field | Requires schema, fixture or test, and documentation updates for the owner. Readers that do not understand it ignore it when it stays outside the closed core and is not required. An extension that changes how a core field is read, or carries authority or security meaning, MUST be marked required by its owner. An authority- or security-bearing extension follows the authority-bearing row. |
| Add required field | Breaking; requires the transition mechanism of the surface's stability class and a version or exact release identity change. |
| Add authority-bearing field | Requires an accepted design, a registered required feature or equivalent contract gate, strict validation, and fail-closed behavior. |
| Remove or rename field | Breaking; update all current consumers and remove aliases in the same release. Once the data-continuity obligation applies, persisted durable data requires a one-way migration. Before then, Retained Data Continuity permits an explicit deployment reset. |
| Add event or command family | Requires schema, discovery where relevant, fixture or test, documentation, and an explicit stability classification. |
| Add closed enum value | Requires consumer handling, documentation, tests, and storage or index updates when relevant. |
| Add extension namespace | Allowed when optional and safely ignorable outside the closed core; readers that do not understand it ignore it. Otherwise its owner MUST mark it required, and a reader that does not understand it MUST fail closed. |
| Change release-coupled operation shape | Update all first-party producers and consumers together, advance exact contract identity, and remove the old shape. |
| Remove persisted durable shape | Once the obligation applies, requires a one-way migration or an explicit data-retirement decision with a migration report. Before then, Retained Data Continuity permits an explicit deployment reset. No permanent legacy reader is required. |
| Change private implementation detail | Remains inside its owner and must continue to satisfy boundary tests. |

Breaking changes to surfaces that ship with each release do not require deprecation windows or compatibility adapters unless a separately accepted contract explicitly creates that obligation. Retained data follows Retained Data Continuity. A change to a settled operation's semantic contract after the launch boundary follows Operation Semantic Promise instead of an in-place reshape. Before that boundary, the release-coupled operation-shape row applies.

## Required Feature Registry

- `requiredFeatures` values MUST be lowercase dot-separated identifiers of the form `<domain>.<area>.<feature>`.
- All feature identifiers MUST be defined in `REQUIRED_FEATURE_REGISTRY` in `@openkit/config-schema` (`packages/config-schema/src/schema-evolution.ts`). Writers MUST NOT invent unregistered identifiers.
- Readers advertise the feature set they support from the same registry; rejection diagnostics MUST name the unsupported identifier.
- Feature identifiers are never removed after an externally supported release; a withdrawn feature stays listed with `withdrawn` status so older records produce a meaningful diagnostic.

The table mirrors `REQUIRED_FEATURE_REGISTRY` and the package test keeps them aligned.

| Feature | Status | Description |
| --- | --- | --- |
| `runtime.evidence.v1` | active | Runtime evidence retains execution outcomes, backend summaries, and evidence bundle linkage. |
| `worker.runtime-provenance.v1` | active | Worker runtime provenance links admitted Agent Environment Packages to retained transcript evidence. |
| `worker.harness-login.v1` | active | Workspace-bound Codex Login requirements and harness Login execution require explicit reader support. |
| `evidence.bundle.v1` | active | Evidence bundles retain exact lineage, content digests, retention, sensitivity, and import disposition. |
| `openkit.workspace-resource-policy.v1` | active | Workspace configuration carries managed resource boundaries and exact associations and prohibitions across verified export. Ordinary portable Workspace import is absent and does not carry them. |
| `openkit.memory-suppression.v1` | active | User Memory suppression reserves forgotten page identities and requires current and historical disclosure suppression. |
| `agent.resource-catalog.v1` | active | Workspace export includes the Skill, MCP, and Agent Plugin portable catalog projection. |
| `audit.retention.legal-hold` | active | Audit retention is controlled by a legal-hold policy. |
| `openkit.work-observations.v1` | active | Turn-scoped work observations, restricted content publication and exact portable reference closure. |
| `openkit.work-observations.truncation.v1` | active | A Turn reap reports the retained observation prefix and its bounded omission summary. |
| `openkit.server-threads.v1` | active | Thread, Turn and Item history has an immutable Server owner without a Workspace anchor. |
| `openkit.thread-entry.v1` | active | Thread records preserve the immutable server-authored conversation or administration entry path. |
| `openkit.knowledge-git-notebook.v1` | active | Notebook Git revisions own page content, exact-base publication and retained history. |
| `openkit.knowledge-owner-scope.v1` | active | Knowledge records retain exact User, Workspace or Server ownership and source restrictions. |
| `openkit.thread-visibility.v1` | active | Thread records require explicit private or Workspace audience and exact private ownership. |
| `session.concurrent-turns` | active | A Harness may process active Turns concurrently only across distinct single-flight Sandbox participants and Threads. |
| `vault.injection.query-param` | active | Vault injection may place secret references into query parameters. |
| `workspace.generative-kernel.v1` | active | Workspace export includes Light App identity, admitted definitions, native records, and app-local audit. |
| `workspace.generative-ui.native-v1` | active | Workspace export includes immutable native Generative UI presentations and their Item references. |
| `workspace.recurring-triggers.v1` | active | Workspace export includes inert recurring definitions and exact occurrence and expired-range history. |
| `workspace.recurring-history.v1` | active | Workspace deletion closures retain the inert recurring definitions and exact occurrence and expired-range history. |
| `workspace.mount.fuse` | active | Workspace input requires a FUSE-style mount implementation. |
| `workspace.writeback.external` | active | Workspace writes are committed through an external writeback mechanism. |

`requiredFeatures` is the preferred gate. `minCoreVersion` is a discouraged escape hatch: writers SHOULD express requirements as features and MAY use `minCoreVersion` only when a requirement genuinely cannot be named as a feature. Readers MUST enforce `minCoreVersion` when present; no current common-envelope writer admits a version-coupled requirement, and `RecordEnvelopeSchema` (`packages/config-schema/src/schema-evolution.ts`) fails closed by refusing any present `minCoreVersion` value rather than ignoring it as an optional descriptive key.

The `worker.harness-login.v1` marker gates the closed Workspace-bound `runtime-token`/`codex-login` requirement and the corresponding current-version harness Login semantics. Retained setup evidence preserves only its visibility discriminator, requirement identity, grant identity, and fixed consumer; it carries no credential material or live declaration identifier. Unknown captured feature names remain evidence, not current launch support. Registering this marker neither enables a Worker capability nor certifies native activation.

The `session.concurrent-turns` identifier describes a Harness capability and never authorizes more than one active Turn in one Sandbox participant or Thread. The current scheduler does not grant this capability.

Writers emit `workspace.generative-kernel.v1` and `workspace.generative-ui.native-v1` only when the corresponding portable families are present. The native UI marker does not admit HTML delegates, saved-view lifecycles, or executable Plugin resources.

Writers emit `workspace.recurring-triggers.v1` and `workspace.recurring-history.v1` for inert recurring definitions and exact occurrence and expired-range history. Unknown required recurring semantics MUST fail closed rather than importing active execution or silently omitting history.

Writers emit `openkit.thread-visibility.v1`, `openkit.knowledge-owner-scope.v1`, and `openkit.knowledge-git-notebook.v1` on the covered record families and dependent export manifests so unsupported readers reject before disclosing private content or weakening mutation guards. Registration does not establish complete User or Server Memory lifecycle implementation.

## Extension Namespaces

Provider-native, adapter-native, and experimental fields must live under explicit extension namespaces when they cross an intentional boundary.

A reader ignores an unknown additive extension namespace outside the closed core. A writer preserves that namespace when rewriting the same canonical record only when preservation is safe and practical. Content from a producer outside the reader's trust boundary is not persisted, forwarded, or displayed unless its owner defines that use.

Unknown required extension namespaces MUST block readiness with an explainable error. Their owners mark extensions required under [Closed Core, Open Extension](#closed-core-open-extension).

## Version And Capability Discovery

Every versioned contract family must expose enough identity for consumers to decide whether they can process it safely.

Discovery may include:

- protocol or contract version
- exact release-coupled contract identity or digest
- supported feature flags
- supported event, item, delta, and command families
- required features
- permission, sandbox, or authority summary support

The exact endpoint or transport shape belongs to the owning projection.

The wire shapes between Core, an environment provider and a Worker Shim are `Release-coupled`. They are not retained formats, and OpenKit promises no compatibility for them between releases. Each peer sends its exact release identity, and a peer with a different version MUST be refused before any effect. The exit after a refusal belongs to the unit, not to the wire: Core recycles the refused Sandbox incarnation once onto the current image, and a refused Host needs a compatible payload through an authorized replacement before it opens a new execution-substrate epoch. If the mismatch stays, retries stop and a maintenance hold is shown. A message from a refused peer authorizes nothing. [Sandbox](sandbox.md#version-mismatch) owns the recycle and [Fault Tolerance](fault-tolerance.md#exit-of-every-hold) owns the hold.

## Storage Strictness Versus Live Projection Strictness

Durable storage and manifest readers MUST ignore unknown additive fields, members, files, and entries outside the closed core, without an owner first declaring a tolerant location. Writers SHOULD preserve those fields when rewriting the same canonical record whenever preservation is safe and practical; an owning record contract MAY require stronger preservation for referenced content. Ignored content from a producer outside the reader's trust boundary is not persisted unless its owner defines that use.

Open extension does not relax protocol, App API, CLI, Skill, or UI projection strictness. A projection MUST emit a strictly valid payload for its exact claimed contract identity and MUST drop safely ignorable storage extensions rather than forwarding unknown fields. Ignored content from a producer outside the reader's trust boundary MUST NOT be persisted, forwarded, or displayed unless its owner defines that use. An owner-defined use still MUST satisfy the projection's claimed contract.

Unsupported authority-bearing semantics, required features, unknown core values, canonical record families, or major format versions MUST fail closed or enter the quarantine behavior defined by their owner.

## Hand-Written Configuration

A reader of operator- or user-authored configuration ignores an unknown key as an open extension, and it reports a warning diagnostic that names the key and its location, so that a configuration written for a newer release does not stop an older one and a misspelled key is not silent. The warning reaches the operator through the same channel as other configuration errors. An unknown value of a closed-core field fails closed at admission and is never coerced, defaulted, or passed on. An unknown key inside an authority-bearing section, and a feature the file declares as required, fail closed. Generated and machine-written configuration follows the storage rules above.

## Relationships To Other Core Aspects

`core-concepts.md` owns shared object boundaries and naming rules.

`protocol.md` owns protocol records, commands, events, envelopes, lifecycle states, error shapes, item delta kinds, and protocol version semantics.

`communication.md` owns command, event, streaming, and transport bindings.

`storage.md`, `identity.md`, `vault.md`, `policy.md`, `sandbox.md`, `mediation.md`, and `evidence.md` own their aspect-specific semantics and invariants.

This document owns the cross-aspect rule for how those contracts are classified, changed, promoted, and judged for conformance.

## Related Docs

- `docs/core/README.md`
- `docs/core/core-concepts.md`
- `docs/core/protocol.md`
- `docs/core/communication.md`
- `docs/core/storage.md`
- `docs/core/identity.md`
- `docs/core/policy.md`
- `docs/core/evidence.md`
