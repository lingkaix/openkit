---
status: Accepted
---
# Contract Evolution Model

This document owns how OpenKit classifies the stability of a contract surface, how a contract surface is stabilized, promoted, changed and removed, when the retained-data continuity obligation starts and which exceptions it has, the closed core and open extension of every owned data shape, the semantic promise of a settled operation, and how an implementation is judged for conformance.

Retained data and durable promises must stay usable across releases. First-party interfaces and implementations that ship together can change together. [Engineering doctrine](../engineering-doctrine.md) explains the data continuity principle.

This document does not own the rules for writing Core documents ([Core README](README.md)), the meaning of shared objects such as Workspace, Thread, Turn and Item ([Core Concepts](core-concepts.md)), protocol records, envelopes, error shapes and protocol version semantics ([Protocol](protocol.md)), command, event and transport bindings ([Communication](communication.md)), storage layout, retained volumes and backup coverage ([Storage](storage.md)), the two planes of the execution environment, affected work and the exit of every hold ([Fault Tolerance](fault-tolerance.md)), retirement of a refused Sandbox incarnation and replacement of a refused Host ([Sandbox](sandbox.md)), operation definition and invocation ([Mediation](mediation.md)), the permission that keeps users from an operation ([Policy](policy.md)), App API endpoints, the current release baseline, implementation migration plans, the class of each individual contract family (the owner of that family), or exact schemas, feature identifiers and version markers (their structured contracts).

## Principles

- Stability is an explicit property of a contract surface. A surface does not become stable because it is public, typed, documented or implemented.
- Compatibility obligations rest on retained data. Retained canonical data and authored configuration stay usable while features and implementation change, as [Retained Data Continuity](#retained-data-continuity) states. A first-party surface that ships with each release carries no compatibility obligation unless a separately accepted contract creates one, so a refactor deletes obsolete implementation instead of adding a compatibility layer, a deprecated shim or a dual write.
- Durable does not mean immutable. A durable contract changes through an explicit design, a version transition, a data migration when one is needed, and matching verification.
- Release-coupled surfaces may break between coordinated OpenKit releases without deprecation windows, aliases or compatibility adapters.
- Experimental and private shapes do not become authority-bearing or persistent dependencies by accident.
- A product projection preserves promoted Core meaning and does not become the owner of that meaning.
- Unknown semantics that affect authority, safety, retention, billing or security fail closed, and so does an extension that changes how a core field is read ([Closed Core, Open Extension](#closed-core-open-extension)).
- Settled mechanisms stay stable, and extension stays open. Deleting obsolete implementation does not license rewriting a settled mechanism, and it does not conflict with a reader that ignores an unknown additive extension.

## Canonical Terms

- `Contract surface` is a named set of semantics, schemas, persisted records, operations, events, manifests, identifiers or validation behavior that a consumer may depend on.
- `Stability class` is the intended lifetime and change discipline of a contract surface.
- `Stabilization mechanism` is the concrete method that preserves and verifies a contract, for example an owning document, a schema version, a conformance fixture, a migration, a required feature or an exact release identity.
- `Current contract` is the accepted contract for the current OpenKit release and every durable contract that it consumes.
- `Contract evolution` is a change to a current contract through the documentation, schema, implementation, migration and verification that its stability class and its contract kind require.
- `Breaking change` is a change that removes, renames, tightens or reinterprets a field, an enum value, an operation, an event, a stored shape, a capability, an authority rule or a validation rule that a supported consumer could depend on.
- `Compatibility shim` is code or schema behavior that accepts an obsolete shape only to keep an old client, an old data shape, an old alias or an old route working after the current contract has moved on.
- `Promotion` is an intentional move of a surface into a stronger stability class after its owner, boundaries, verification and change mechanism are defined.
- `Conformance` means that an implementation, a projection, an adapter or a package preserves the OpenKit contracts that it claims to support.
- `Conformance fixture` is a machine-readable example that proves that schemas, parsers, generated projections and implementation behavior agree with a named contract version.
- `Required feature` is a declared capability or semantic requirement that a reader must understand before it can safely process a record, a manifest or a storage family.

## Two-Axis Stability Model

Every intentional contract surface has a place on two independent axes:

1. Its stability class states how long consumers may depend on its meaning.
2. Its stabilization mechanism states how that meaning is represented, changed and verified.

A schema is not automatically durable, and a durable semantic contract does not need one universal schema mechanism.

- When the defaults in [Default Classification](#default-classification) leave either axis unclear, the owning Core aspect or the family's accepted structured contract MUST state both axes. An accepted clause of the archive counts as a structured contract until its successor lands or the engineer retires it. (`A-EVO-1`; tier 2; enforced by: review)

## Stability Classes

- `Durable`: the meaning stays coherent across ordinary OpenKit releases, and persisted or portable history stays processable. It is the only class that promises cross-release semantic continuity.
- `Release-coupled`: supported components work only as one exact OpenKit release set. It promises correctness inside the same release, not a support window, and no compatibility across releases.
- `Experimental`: the surface is available for bounded learning and may change or disappear without migration or deprecation. It is an intentional learning surface.
- `Private`: the surface is an implementation detail with no consumer contract. It is the default for implementation details that nobody deliberately exposed.

Each class has its own breaking-change rule:

- A breaking change to a `Durable` surface MUST have an accepted design, an explicit version or feature transition where one applies, a migration for the affected persisted data, and matching conformance evidence. It MUST NOT add a compatibility layer, a deprecated shim or a dual write, except to satisfy a separately accepted contract obligation. A bounded, accepted one-way migration is not a shim. (`A-EVO-2`; tier 2; enforced by: review)
- A `Release-coupled` surface MAY break in the next coordinated release when all first-party producers and consumers change together, the old shapes are removed, and a version mismatch fails with a typed diagnostic. (`A-EVO-3`; tier 2; enforced by: review)
- An `Experimental` surface MAY break or be removed, but it MUST stay visibly marked, and it MUST NOT carry authority or become the only representation of a durable source of truth. (`A-EVO-4`; tier 1; enforced by: review)
- A `Private` surface MAY change freely inside its owner, but boundary checks MUST stop it from leaking into a durable, release-coupled, persisted, exported or user-visible contract. (`A-EVO-5`; tier 2; enforced by: review)

## Default Classification

These defaults decide the class of a surface when its owner states no explicit exception.

- Accepted Core semantics and invariants MUST be `Durable`. (`A-EVO-6`; tier 2; enforced by: review)
- From the first stable release, retained canonical data and authored configuration MUST be `Durable` representations under [Retained Data Continuity](#retained-data-continuity). A portable format, authority boundary or cross-release protocol family MUST be classified as `Durable` only if the owning Core aspect or the family's accepted structured contract explicitly identifies it as such and defines how it evolves. This includes an accepted clause of the archive until its successor lands or the engineer retires it. (`A-EVO-7`; tier 2; enforced by: review)
- App APIs, generated API projections, first-party clients, bundled CLIs, unified Skills, Web projections, and other presentation or operation surfaces MUST be `Release-coupled` by default. (`A-EVO-8`; tier 2; enforced by: review)
- A surface that is explicitly labeled experimental MUST be `Experimental` until promotion. (`A-EVO-9`; tier 2; enforced by: review)
- Package layout, database engine details, provider-native payloads, adapter-native events, backend handles, local paths, process commands, caches and diagnostics internals MUST be `Private` unless deliberately promoted. Implementation-private payloads, native runtime logs, provider-native events, backend diagnostics, launch commands, absolute local paths and environment variables MUST NOT become supported contracts by accident. (`A-EVO-10`; tier 2; enforced by: review)
- A surface without an intentional owner and classification MUST NOT be treated as a contract only because a consumer can observe it now. (`A-EVO-11`; tier 2; enforced by: review)
- A compatibility promise to an independently versioned third-party client MUST come from a separately accepted support policy and an explicit promotion of the relevant API surface. (`A-EVO-12`; tier 2; enforced by: review)

Operation semantic contracts follow [Operation Semantic Promise](#operation-semantic-promise).

## Closed Core, Open Extension

Every owned data shape separates a closed core from an open extension. Owned data shapes are storage records and file formats, directory layouts, configuration, and interface and protocol messages. A shape that instructs its receiver to perform an effect, or that carries authority, is authority-bearing; another shape is descriptive. A reader that ignores content does not act on it.

- An authority-bearing shape MUST refuse unknown fields. A descriptive shape MUST ignore unknown keys outside its closed core. (`A-EVO-13`; tier 1; enforced by: `apps/nanocore/src/config/config-tolerance.test.ts` case "keeps unknown authority keys and unsupported declared features blocking", `packages/config-schema/src/schema-evolution.test.ts` case "accepts unknown optional fields while validating known envelope fields", review)
- The values of each core field are a closed set with one owner. An unknown core value MUST fail closed at admission and MUST NOT be coerced, defaulted or passed on. (`A-EVO-14`; tier 1; enforced by: `packages/config-schema/src/schema-evolution.test.ts` case "rejects an unsupported organization owner scope in the common parser and rewriter", review)
- A reader MUST ignore unknown additive fields, members, files and entries outside the closed core, and MUST NOT require an owner to declare a tolerant location first. (`A-EVO-15`; tier 2; enforced by: `packages/config-schema/src/schema-evolution.test.ts` case "accepts unknown optional fields while validating known envelope fields", `apps/nanocore/src/storage/turn-steer-obligations.test.ts` case "keeps what a later version added to the record, and reads the attempt only from its row", review)
- Ignored content from a producer outside the reader's trust boundary MUST NOT be persisted, forwarded or displayed unless its owner defines that use. (`A-EVO-16`; tier 1; enforced by: review)
- An extension that changes how a core field is read, or that carries authority or security meaning, is not safely ignorable. Its owner MUST mark it required through the shape's required-feature gate or an equivalent contract gate, and a reader that does not understand it MUST fail closed and MUST NOT ignore or infer it. (`A-EVO-17`; tier 1; enforced by: `packages/config-schema/src/schema-evolution.test.ts` case "fails closed for unsupported required features", review)

This rule governs data shapes and their readers. It does not authorize a code extension point before a second variant exists. [Hand-Written Configuration](#hand-written-configuration) adds a warning for an unknown key in authored configuration, and the warning does not apply the key.

## Retained Data Continuity

Retained canonical data includes file-backed records, persisted protocol records, retained evidence (including non-authorizing and diagnostic evidence), and source-of-truth database records.

- The first stable release starts the continuity obligation. A prerelease does not start it. From that release onward, retained canonical data and authored configuration MUST stay usable as features, implementations and projections change. Before that release, a deployment MAY reset its data instead of migrating it. (`A-EVO-18`; tier 2; enforced by: `apps/nanocore/src/storage/direct-task-decision-subject-retained.contract.test.ts` cases "reads pre-gh-908 PermissionDecision rows unchanged via permission.workspace-list" and "grants an open pre-gh-908 Worker Tool approval across restart once, and stops another when a current Agent prohibition exists", review)
- Once the obligation applies, a change MUST extend a retained format additively or carry it forward through an accepted one-way migration. A temporary migration path MUST have that accepted design. A permanent legacy reader or a dual write MUST NOT exist. Removing retained data MUST have an explicit data-retirement decision. (`A-EVO-19`; tier 2; enforced by: review)
- The owning implementation of retained data MAY stay `Private`. App API responses and execution contracts delivered to Workers stay `Release-coupled` unless separately promoted. A reset permission changes no semantic owner, and Core semantics stay `Durable`. (`A-EVO-20`; tier 2; enforced by: review)
- Opaque Worker volumes, native agent history and retained images MUST follow the same continuity start condition under [Storage](storage.md), without an OpenKit format promise. Rebuildable derivatives, caches, disposable diagnostics and operational telemetry keep the classifications of their owners. (`A-EVO-21`; tier 2; enforced by: review)
- If a release cannot read the retained data of the previous release, its release record and its operator procedure MUST state that limit. (`A-EVO-22`; tier 2; enforced by: review)
- An explicit operator reset MUST preserve the protected deployment accounts under their deployment-operation owner. Startup MUST NOT reset data automatically. A reset permission MUST NOT waive authorization, effect-domain fencing, credential handling or another safety baseline rule, and retention holds, revocation, authorization and unresolved effects stay binding during a reset. (`A-EVO-23`; tier 1; enforced by: review)
- A reset MUST NOT serve as boot-time rewriting, migration failure recovery, an external-effect replay, or permission to widen an existing automated update grant. Completed cutovers stand. (`A-EVO-24`; tier 1; enforced by: review)
- The [storage cutover](#storage-cutover) is the sole exception after the first stable release. All other stable updates MUST preserve retained data. (`A-EVO-25`; tier 2; enforced by: review)

### Storage Cutover

The storage cutover establishes a new baseline once. It requires a verified offline archive and a fresh installation. Later migrations follow the normal continuity rules. External protocols keep their own versions. The [retained format register](retained-format-register.json) identifies the exact release boundary, deployments and starting versions.

- Only the deployments explicitly authorized for this cutover MAY reset. They MUST install on a fresh root without predecessor data. The cutover release MUST NOT include a reader or migration path for predecessor data or offer users a general reset procedure. (`A-EVO-26`; tier 2; enforced by: `apps/nanocore/src/contract/older-data-is-refused-unchanged.test.ts` case "is refused at the start and keeps every byte, for %s", review)
- The cutover release MUST refuse a root without its baseline identity. The in-platform updater MUST refuse the transition from the predecessor series to this release. (`A-EVO-27`; tier 2; enforced by: `apps/nanocore/src/contract/older-data-is-refused-unchanged.test.ts` case "is refused at the start and keeps every byte, for %s", review)
- A rollback MUST restore the predecessor image and the verified whole-root archive as a pair, with its protected bindings. (`A-EVO-28`; tier 3; enforced by: review)
- Until the cutover release is tagged, a settled App API operation MAY change its semantic contract in place and keep its identifier. Each change MUST replace the recorded semantic digest and add one entry to the single list of breaking operation changes published in the release notes. Each entry MUST give the operation identifier, both digests and a reason. (`A-EVO-29`; tier 2; enforced by: check:scripts/validate-operation-stability.mjs, review)

### Retained Records And Views

From the cutover baseline, one test decides whether a stored record of the execution environment is retained. [Fault Tolerance](fault-tolerance.md#planes) owns the Decision Plane and the Observation Plane that the test uses.

- The meaning of an identifier, a hash input, a key input, a proof value and a receipt value MUST be final at the cutover baseline. (`A-EVO-30`; tier 2; enforced by: review)
- Every record of the Decision Plane MUST be retained: a decision with its desired state, its draining state and its latches; an exclusion claim; an effect; a receipt. Each reference that recovery follows after a lifetime ended MUST be retained too: a join to a previous epoch of the execution environment, an open operation key, a fingerprint, an attachment generation. A retained record MUST change only by an additive forward migration. (`A-EVO-31`; tier 2; enforced by: review)
- A record of the Observation Plane is a view: observed state, readiness, heartbeat, counts, the capacity view, and the private runtime directories of a Host. The test for a view is this: when every such record is dropped at any moment, the result is a new report and never a decision. A release MAY drop views when it opens a root. A private runtime directory MUST be dropped only after its writer is fenced. (`A-EVO-32`; tier 2; enforced by: review)
- An observation that a decision cites as its proof MUST be retained with that decision. (`A-EVO-33`; tier 3; enforced by: review)
- If a durable reader needs a record after its writer has stopped, the record MUST be retained. This includes records of previous execution environments that recovery still reads. (`A-EVO-34`; tier 3; enforced by: review)
- A reader of a retained record MUST handle several rows where the model allows several units. A limit on the number of units is configuration and MUST NOT be part of a format. (`A-EVO-35`; tier 2; enforced by: review)

## Operation Semantic Promise

The launch boundary is the publication of the first stable release. Publication starts the promise below. An operation has one of three stability markers: settled, release-coupled or experimental. An experimental operation is an unsettled feature that carries no authority. The marker is release metadata, and the semantic promise starts at publication, independently of the marker of each retained format.

- Before the launch boundary, an operation semantic contract MUST stay `Release-coupled` and changes with the coordinated release under the release-coupled rules. At the launch boundary, a settled operation semantic contract MUST become `Durable`, with this section as its evolution rule, and its transport, packaging and user-interface projections MUST stay at their existing stability classes. (`A-EVO-36`; tier 2; enforced by: review)
- Every shipped operation definition MUST carry a stability marker, and discovery MUST expose that marker. (`A-EVO-37`; tier 2; enforced by: check:scripts/validate-operation-stability.mjs, review)
- An operation MUST be settled when any actual retained authored reference, delivered-Skill dependency or accepted real-use invocation qualifies it. Concrete bindings, including user-authored bindings, are actual references; a schema that could name any operation is not. A delivered Skill qualifies an operation only when it depends on the operation; a literal ID alone does not prove that dependency. Dynamic discovery dependencies MUST be inventoried, and unknown evidence MUST stay unknown. (`A-EVO-38`; tier 2; enforced by: review)
- Every other operation that first-party clients or runtime discovery need, including authority-bearing operations such as bootstrap and administration, MUST be release-coupled. A release-coupled operation MUST require an exact release identity, same-release conformance and a typed mismatch failure; its retained outputs and bindings keep their own continuity. (`A-EVO-39`; tier 2; enforced by: review)
- Only a feature that is deliberately not shipped MAY be excluded from discovery and dispatch. (`A-EVO-40`; tier 2; enforced by: review)
- After the launch boundary, a settled operation semantic contract is frozen and MUST NOT be modified in place, except for a settled App API operation inside the [period before the cutover release is tagged](#storage-cutover). The frozen contract is the operation's input and output meaning, its effects and its declared authority requirements. Transport placement, packaging and user-interface details are not frozen and stay with their owners at their existing stability class. (`A-EVO-41`; tier 2; enforced by: check:scripts/validate-operation-stability.mjs)
- Outside that exception, a later release MAY only add, deprecate or retire a settled operation, and an operation ID MUST NOT be reused. (`A-EVO-42`; tier 2; enforced by: check:scripts/validate-operation-stability.mjs)
- Deprecation MUST keep the same operation invocable under its existing semantic contract. It MAY name an optional replacement, and it MUST NOT redirect the call or add a second shape. (`A-EVO-43`; tier 2; enforced by: review)
- Retirement in a later release MUST remove the operation from discovery and execution, and a call MUST then fail with a typed error, not through a compatibility adapter. (`A-EVO-44`; tier 2; enforced by: `apps/nanocore/src/operation-json-routes.contract.test.ts` case "omits retired operations from OpenAPI and returns typed ApiError JSON for unmatched operation POSTs while keeping live and non-operation routes intact", `apps/nanocore/src/contract/a-retired-operation-is-gone.test.ts` cases "a call of the retired scheduler.retry answers like a call of an operation that never existed" and "the published operation document does not name the retired scheduler.retry", review)
- An implementation repair that restores the accepted semantic contract is not a new meaning. Current policy, resource state, revocation and effect preconditions MAY still deny an unchanged operation. (`A-EVO-45`; tier 1; enforced by: review)
- An operation change alone MUST NOT authorize discarding retained records or captured bindings. They follow [Retained Data Continuity](#retained-data-continuity) at its stated release boundary, including the single storage cutover exception, also when an operation changes before launch. (`A-EVO-46`; tier 1; enforced by: review)

Deprecation and retirement are release decisions. Blocking an operation is a deployment decision and does not change the operation definition. An operation that the deployment cannot support is an availability condition that its owner already reports, and it is not policy. An owner's or an administrator's choice to keep users from an operation is a permission that [Policy](policy.md) owns; this document does not define it.

## Stabilization Mechanisms

Each contract kind uses its own stabilization mechanism:

- Core semantics and lifecycle invariants MUST have one canonical Core owner, normative invariants, explicit promotion, and conformance coverage at every claimed projection. (`A-EVO-47`; tier 2; enforced by: review)
- A durable protocol or schema family MUST have an explicit version identity, strict schemas as the source of truth for the known core, generated schema drift checks where they apply, valid and invalid fixtures, and capability or required-feature discovery for an extension that changes how a core field is read or that carries authority or security meaning. Its readers MUST NOT reject unknown additive content. (`A-EVO-48`; tier 2; enforced by: `packages/protocol/src/channel.test.ts` cases "accepts the published exchanges and rejects the counterexamples in both readers" and "A-EVO-13: only program, account and capabilities ignore unknown request fields", review)
- Persisted data and storage ownership MUST have a schema or layout version, a source-of-truth declaration and recovery behavior. [Retained Data Continuity](#retained-data-continuity) decides when a breaking change needs a one-way migration, a migration report and continuity verification, or when it MAY use an explicit pre-stable reset. (`A-EVO-49`; tier 2; enforced by: review)
- An export or a portable manifest MUST have a format version, exact inventory and integrity validation, and required-feature handling, and, for any import that an owner accepts, import fixtures and explicit identity or authority rebinding rules. Lossless re-import into OpenKit is not an export requirement. (`A-EVO-50`; tier 2; enforced by: review)
- Backup and restore MUST be a mechanism separate from export, with consistency and integrity validation, restore round-trip tests, identity handling, and recovery behavior for retained data. (`A-EVO-51`; tier 3; enforced by: review)
- Identity, permission, Vault, audit, retention and other authority-bearing semantics MUST have strict validation, deny-by-default behavior, required-feature or minimum-contract gating for new authority, redaction, durable attribution, and fail-closed handling for unsupported semantics. (`A-EVO-52`; tier 1; enforced by: review)
- A release-coupled operation or presentation surface MUST have one source of truth, an exact contract identity or digest, same-release contract coverage, a typed incompatibility, and removal of superseded aliases and parallel shapes. Its consumers MUST fail with a typed incompatibility instead of guessing across an unknown contract identity. (`A-EVO-53`; tier 2; enforced by: review)
- An experimental surface MUST have a visible experimental marker, a bounded owner and purpose, no authority-bearing use, no exclusive ownership of a durable source of truth, and an explicit promotion or removal decision before release. (`A-EVO-54`; tier 1; enforced by: review)
- A private implementation surface MUST have cohesive local ownership and boundary tests that prevent its accidental projection into supported contracts. (`A-EVO-55`; tier 2; enforced by: review)

## Promotion Rules

- A surface MAY be promoted only when all of these are true: its owner and non-owner boundaries are explicit; its intended consumers and stability class are explicit; its semantic invariants are settled; its schema, version, feature, migration or release-identity mechanism is defined as it applies; its valid, invalid, mismatch and failure behavior is verifiable; for each owned data shape, its closed core and open extension are explicit and an unknown core value fails closed at admission; authority-bearing unknowns fail closed; and every existing first-party projection agrees with the promoted meaning or is explicitly outside the claim. (`A-EVO-56`; tier 2; enforced by: review)
- Promotion from `Experimental` or `Private` is a contract change. Existing accidental consumers MUST NOT force a promotion and MUST NOT create a compatibility obligation. (`A-EVO-57`; tier 2; enforced by: review)

## Demotion And Removal

- A `Durable` surface MAY be removed or reinterpreted only through an accepted design and a versioned transition that preserves or explicitly migrates the affected durable data. (`A-EVO-58`; tier 2; enforced by: review)
- A `Release-coupled` surface MAY be replaced in the next coordinated release without a deprecation period, but its old producers, consumers, aliases, routes, schemas and tests MUST be removed together. (`A-EVO-59`; tier 2; enforced by: review)
- An `Experimental` surface MAY be removed directly after its bounded evidence and any accepted conclusions are retained. (`A-EVO-60`; tier 2; enforced by: review)
- A `Private` surface MAY be changed or deleted inside its owner without a contract process. (`A-EVO-61`; tier 2; enforced by: review)
- A surface MUST NOT be relabeled to a weaker class only to avoid an applicable migration or verification obligation. The accepted pre-stable reset boundary does not demote Core semantics. (`A-EVO-62`; tier 2; enforced by: review)

After the launch boundary, the replacement of a settled operation semantic contract follows [Operation Semantic Promise](#operation-semantic-promise).

## Change Rules

These rules add to the class rules above for common changes.

- Adding an optional descriptive field MUST update the owner's schema, a fixture or test, and its documentation. (`A-EVO-63`; tier 2; enforced by: review)
- Adding a required field is a breaking change: it MUST use the transition mechanism of the surface's stability class and MUST change the version or the exact release identity. (`A-EVO-64`; tier 2; enforced by: review)
- Adding an authority-bearing field MUST have an accepted design, a registered required feature or an equivalent contract gate, strict validation, and fail-closed behavior. (`A-EVO-65`; tier 1; enforced by: review)
- Removing or renaming a field is a breaking change: every current consumer MUST be updated and aliases MUST be removed in the same release. (`A-EVO-66`; tier 2; enforced by: review)
- Adding an event or command family MUST add its schema, discovery where it applies, a fixture or test, documentation, and an explicit stability classification. (`A-EVO-67`; tier 2; enforced by: review)
- Adding a closed enum value MUST add consumer handling, documentation and tests, and storage or index updates where they apply. (`A-EVO-68`; tier 2; enforced by: review)
- Once the continuity obligation applies, removing a persisted durable shape MUST use a one-way migration, or an explicit data-retirement decision with a migration report. Before then, [Retained Data Continuity](#retained-data-continuity) permits an explicit deployment reset. No permanent legacy reader is required. (`A-EVO-69`; tier 2; enforced by: review)

## Required Feature Registry

One shared registry in the configuration schema package holds every required-feature identifier, with its status (active or withdrawn) and its description.

- A required-feature identifier MUST be a lowercase, dot-separated registered name with no fixed number of parts (`session.concurrent-turns` has two, and `openkit.turn-files.given.v1` has four). (`A-EVO-70`; tier 2; enforced by: `packages/config-schema/src/schema-evolution.ts`, review)
- Every required-feature identifier MUST be defined in the shared registry, and a writer MUST NOT invent an unregistered identifier. (`A-EVO-71`; tier 2; enforced by: packages/config-schema/src/schema-evolution.test.ts "rejects writer-required features that are not in the registry", review)
- A reader MUST advertise the feature set that it supports from the same registry, and a rejection diagnostic MUST name the unsupported identifier. (`A-EVO-72`; tier 2; enforced by: packages/config-schema/src/schema-evolution.test.ts "registers the evidence writer feature %s and requires explicit reader support", review)
- A feature identifier MUST NOT be removed after an externally supported release. A withdrawn feature MUST stay listed with withdrawn status, so that older records produce a meaningful diagnostic. (`A-EVO-73`; tier 2; enforced by: review)
- A writer SHOULD express a reader requirement as a required feature, and MAY use a minimum Core version only when the requirement cannot be named as a feature. A reader MUST enforce a minimum Core version when one is present. (`A-EVO-74`; tier 2; enforced by: `packages/config-schema/src/schema-evolution.test.ts` case "refuses an unmet minimum Core version rather than treating it as descriptive data", review)
- Registering the harness Login required feature (`worker.harness-login.v1`) MUST NOT enable a Worker capability or certify native activation. Retained setup evidence for it MUST keep only its visibility discriminator, requirement identity, grant identity and fixed consumer, and MUST NOT carry credential material or a live declaration identifier. An unknown captured feature name MUST stay evidence and MUST NOT count as current launch support. (`A-EVO-75`; tier 1; enforced by: review)
- The concurrent Turns required feature (`session.concurrent-turns`) is a registered name of two parts. It describes a Harness capability and MUST NOT authorize more than one active Turn in one Sandbox participant or one Thread. (`A-EVO-76`; tier 2; enforced by: review)
- A writer MUST emit the Generative Kernel and native Generative UI required features (`workspace.generative-kernel.v1`, `workspace.generative-ui.native-v1`) only when the corresponding portable families are present. The native Generative UI feature MUST NOT admit HTML delegates, saved-view lifecycles or executable Plugin resources. (`A-EVO-77`; tier 1; enforced by: review)
- A writer MUST emit the recurring trigger and recurring history required features (`workspace.recurring-triggers.v1`, `workspace.recurring-history.v1`) for inert recurring definitions and for exact occurrence and expired-range history. Unknown required recurring semantics MUST fail closed and MUST NOT import active execution or silently omit history. (`A-EVO-78`; tier 1; enforced by: review)
- A writer MUST emit the Thread visibility, Knowledge owner scope and Knowledge Git notebook required features (`openkit.thread-visibility.v1`, `openkit.knowledge-owner-scope.v1`, `openkit.knowledge-git-notebook.v1`) on the covered record families and on their dependent export manifests, so that a reader without support refuses before it discloses private content or weakens a mutation guard. (`A-EVO-79`; tier 1; enforced by: review)

The following table mirrors the required features in the shared registry. The registry check compares the identifier, status and description of each entry.

| Feature | Status | Description |
| --- | --- | --- |
| `runtime.evidence.v1` | active | Runtime evidence retains execution outcomes, backend summaries, and evidence bundle linkage. |
| `worker.runtime-provenance.v1` | active | Worker runtime provenance links admitted Agent Environment Packages to retained transcript evidence. |
| `openkit.agent-connectors.v1` | active | The base Agent configuration selects Server connectors by distinct entry IDs. |
| `worker.harness-login.v1` | active | Workspace-bound Codex Login requirements and harness Login execution require explicit reader support. |
| `evidence.bundle.v1` | active | Evidence bundles retain exact lineage, content digests, retention, sensitivity, and import disposition. |
| `gateway.routing.v1` | active | Gateway logical models support layered routes (concrete or nested logical members, empty or preset tier routes) and explicit per-layer routing strategies without autoFailover. |
| `openkit.workspace-resource-policy.v1` | active | Workspace configuration carries managed resource boundaries and exact associations and prohibitions across verified export. Ordinary portable Workspace import is absent and does not carry them. |
| `openkit.memory-suppression.v1` | active | User Memory suppression reserves forgotten page identities and requires current and historical disclosure suppression. |
| `agent.resource-catalog.v1` | active | Workspace export includes the Skill, MCP, and Agent Plugin portable catalog projection. |
| `audit.retention.legal-hold` | active | Audit retention is controlled by a legal-hold policy. |
| `openkit.turn-files.given.v1` | active | The bytes of the files that a Turn names lie beside another Turn, which its fileInputsTurn names. |
| `openkit.turn-knowledge.v1` | active | A Turn names the retrieval trace, with its digest, of everything that it was given of Knowledge. |
| `openkit.work-observations.v1` | active | Turn-scoped work observations, restricted content publication and exact portable reference closure. |
| `openkit.work-observations.truncation.v1` | active | A Turn states that its record of observations is incomplete, with one bounded omission summary. |
| `openkit.server-threads.v1` | active | Thread, Turn and Item history has an immutable Server owner without a Workspace anchor. |
| `openkit.thread-entry.v1` | active | Thread records preserve the immutable server-authored conversation or administration entry path. |
| `openkit.knowledge-git-notebook.v1` | active | Notebook Git revisions own page content and retained history, and no publication overwrites a page that moved on. |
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

## Extension Namespaces

- Provider-native, adapter-native and experimental fields MUST live under explicit extension namespaces when they cross an intentional boundary. (`A-EVO-80`; tier 2; enforced by: review)
- An unknown required extension namespace MUST block readiness with an explainable error. (`A-EVO-81`; tier 2; enforced by: review)

## Version And Capability Discovery

- Every versioned contract family MUST expose enough identity for a consumer to decide whether it can process the family safely. (`A-EVO-82`; tier 2; enforced by: review)
- The wire shapes between Core and an environment provider (such as NanoHost) are not retained formats. One transport revision identifies them, not the release: each peer MUST send its transport revision, a peer with another transport revision MUST be refused before admission, readiness or any execution effect, and a peer of another release with the same transport revision MUST NOT be refused for its release. This admission rule is durable; the wire between two transport revisions has no promise: the revision MUST change when the format or the meaning of a message that was supported before changes, including its effects. The published Worker Shim contract subset (`openkit-worker-v2`: OCI label `org.openkit.worker.contract` and the bounded live poll report carrying `contract` and `adapters[]` with `kind`, `nativeVersion` and `features`) is `Durable`: Core admits a Worker image and live endpoint by exact contract ID, supported adapter kind and native version, and required features regardless of Worker build history; unknown optional fields and features MUST be ignored, while absent, malformed, incompatible or unknown required entries MUST be refused before any credentials, imports or work commands are sent. A changed required field, semantic interpretation, permission or bootstrap rule requires a new contract ID and an explicit transition without reinterpreting an older contract ID. A message from a refused peer MUST NOT authorize anything. (`A-EVO-83`; tier 2; enforced by: `apps/nanohost/src/session/nanocore_session.rs` case "transport_revision_mismatch_is_typed_before_readiness_or_effects", `apps/nanocore/src/contract/a-host-that-is-gone-for-good.test.ts` cases "refuses the decision for a Host that still runs, whatever Core answers to it" and "waits also after its Tokens were withdrawn, but not for what that machine calls later", `apps/nanocore/src/contract/workers-start-only-from-an-accepted-image.test.ts` case "fails its Turn visibly when it %s, and later work gets a new Worker", review)

Discovery may include the protocol or contract version, the exact release-coupled contract identity or digest, supported feature flags, the supported event, item, delta and command families, required features, and support for permission, sandbox or authority summaries. The owning projection owns the exact endpoint or transport shape. The exit after a version refusal belongs to the refused unit, not to the wire: [Sandbox](sandbox.md#version-mismatch) owns retirement of a refused Sandbox incarnation and replacement of a refused Host. [Fault Tolerance](fault-tolerance.md#exit-of-every-hold) owns the affected work and the exit of every hold.

## Storage Strictness Versus Live Projection Strictness

- A writer SHOULD preserve ignored fields when it rewrites the same canonical record, whenever preservation is safe and practical. An owning record contract MAY require stronger preservation for referenced content. (`A-EVO-84`; tier 2; enforced by: packages/config-schema/src/schema-evolution.test.ts "preserves unknown optional fields during same-record rewrites", review)
- Open extension does not relax the strictness of a protocol, App API, CLI, Skill or UI projection. A projection MUST emit a strictly valid payload for its exact claimed contract identity, and it MUST drop safely ignorable storage extensions instead of forwarding unknown fields. An owner-defined use of ignored content MUST still satisfy the projection's claimed contract. (`A-EVO-85`; tier 2; enforced by: review)
- Unsupported authority-bearing semantics, unsupported required features, unknown core values, unknown canonical record families and unsupported major format versions MUST fail closed or enter the quarantine behavior that their owner defines. (`A-EVO-86`; tier 1; enforced by: `packages/config-schema/src/schema-evolution.test.ts` cases "fails closed for unsupported required features" and "rejects an unsupported major version before decoding the envelope payload", review)

## Hand-Written Configuration

- A reader of operator- or user-authored configuration MUST ignore an unknown key as an open extension and MUST report a warning diagnostic that names the key and its location, through the same channel as other configuration errors, so that a configuration written for a newer release does not stop an older one and a misspelled key is not silent. (`A-EVO-87`; tier 2; enforced by: `apps/nanocore/src/config/config-tolerance.test.ts` case "loads an unknown optional Server key, reports its location, and preserves authored bytes on edit", review)
- In authored configuration, an unknown value of a closed-core field, an unknown key inside an authority-bearing section, and a feature that the file declares as required MUST fail closed. (`A-EVO-88`; tier 1; enforced by: `apps/nanocore/src/contract/authored-configuration-fails-closed.test.ts` case "of a deployment stops its start when it %s, until it is corrected", `apps/nanocore/src/storage/damaged-policy-readers.contract.test.ts` case "never opens a restricted Thread when it %s", `apps/nanocore/src/config/config-tolerance.test.ts` case "keeps unknown authority keys and unsupported declared features blocking")

Generated and machine-written configuration follows the storage rules above.

## Conformance Dimensions

- `Core model conformance` means that an implementation preserves the Core object boundaries, naming rules, ownership hierarchy and contract-evolution rules.
- `Protocol conformance` means that an implementation preserves the claimed protocol version, IDs, request IDs, event envelopes, error shapes, ordering rules, item lifecycle and schema rules.
- `Product projection conformance` means that an App API, a client, a Skill, a CLI, a UI, an adapter, a storage layer or an external bridge projects the Core model without redefining it.
- `Boundary conformance` means that an implementation does not expose private runtime configuration, provider state, OAuth state, diagnostics, backend paths, worker-private handles, launch commands or environment variables as promoted Core contracts.

A conformance dimension describes what is verified. It is not a stability class and MUST NOT be used as a substitute for `Durable`, `Release-coupled`, `Experimental` or `Private`.

## Partial Conformance

- An implementation MAY claim conformance only for the contract families that it actually supports. (`A-EVO-89`; tier 2; enforced by: review)
- Deferred implementation MUST NOT redefine a promoted concept, use conflicting names, emit shapes that block later implementation, or claim a complete surface when required producers or enforcement points are absent. (`A-EVO-90`; tier 2; enforced by: review)

## Schema And Fixture Conformance

- Strict schemas MUST be the source of truth for the known core of protocol and release-coupled payloads, and fixtures for known records, commands and events MUST use strict schemas for that known core. A forward-compatible live stream reader MAY preserve unknown optional event or payload families. (`A-EVO-91`; tier 2; enforced by: review)
- Every fixture file that targets a versioned family MUST identify the version or the contract identity that it targets. (`A-EVO-92`; tier 2; enforced by: review)

Conformance coverage should include, where relevant: IDs, timestamps and request correlation; event envelope shape and stream ordering; item lifecycle and item-delta compatibility; valid and invalid schema examples; exact contract or protocol identity; additive optional field handling, including that readers ignore unknown additive content and do not reject it; unsupported required-feature handling; unknown core values that fail closed without coercion, defaulting or passing on; authority-bearing fail-closed behavior; export boundaries for private schemas; and migration and data-continuity evidence for durable persisted changes.

## Invariants

- Every supported surface MUST follow its declared stability class and stabilization mechanism. (`A-EVO-93`; tier 2; enforced by: review)
- A refactor MUST remove an obsolete implementation instead of adding a compatibility layer, a deprecated shim or a dual write. A breaking change to retained data MUST follow [Retained Data Continuity](#retained-data-continuity). A temporary migration path exists only when the accepted design defines one. A transition that a separately accepted contract requires MUST follow that contract's lifecycle; it is not an exception for keeping obsolete code. (`A-EVO-94`; tier 2; enforced by: review)
- Product projections, App APIs, adapters, storage layers, runtime bridges, Skills, CLIs and UI read models MUST NOT redefine the Core concepts that they only project. (`A-EVO-95`; tier 2; enforced by: review)
- A newly introduced external dependency MUST use an official, unmodified release. A missing stock capability MUST be handled through a bounded local guard, an upstream change or a design reconsideration, not through a dependency fork, patch or monkey-patch. A previously authorized vendor snapshot keeps its existing governed status. (`A-EVO-96`; tier 2; enforced by: review)
- A change to a promoted aspect MUST update the owning document, the matching schemas or fixtures, the affected migrations, and the implementation tests that enforce the behavior. (`A-EVO-97`; tier 2; enforced by: review)
