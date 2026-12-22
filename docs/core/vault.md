---
status: Accepted
---
# Vault Model

This document owns Vault references, Vault grants, Vault injection with its plan and receipt records, the evidence of Vault use, rotation and revocation, and the rule that secret material stays outside prompts, knowledge, Artifacts, logs and ordinary Workspace records.

The Vault is the secure credential boundary for a Workspace or another declared scope. Agents need credentials for model providers, MCP servers, external APIs, repositories, cloud services and internal systems; the Vault lets Core reference, grant, inject, audit, rotate and revoke the use of a secret without putting the secret into any of those records.

This document does not own permission ([Policy](policy.md)), containment ([Sandbox](sandbox.md)), knowledge, agent setup fields, transports, storage layout, provider-native secret payloads or a concrete Vault backend. Those aspects can reference Vault records.

## Principles

- A secret value is never ordinary Workspace content.
- Core records carry Vault references, grants, injection summaries and audit metadata, never secret values.
- Policy decides whether a subject may use a Vault reference; the Vault defines how secret material is referenced and injected.
- Injection is scoped, revocable, auditable and outside the agent prompt context.
- Backend storage handles and provider-native secret payloads are implementation details unless a Core design promotes them.

## Boundary

- The Vault owns secret material and secret references.
- [Policy](policy.md) decides whether a subject may use a Vault reference.
- The [Sandbox](sandbox.md) limits where and how an injected credential can be reached.
- Capability routing ([Mediation](mediation.md)) applies the injection contract when a capability call needs a credential.
- [Storage](storage.md) can keep Vault metadata, references, grants and audit records; ordinary Workspace storage never keeps a plain secret value.

## Scope

A Vault record belongs to the Server, a User or a Workspace. A Server provider configuration can use secret references for credentials of the whole deployment.

- Use of a Vault record across scopes MUST be explicit and auditable. (`A-VLT-1`; tier 1; enforced by: review)

## Core Concepts

- `SecretVault` is the secure boundary for one Workspace or another declared scope.
- `VaultReference` is a non-secret, stable reference to secret material.
- `VaultGrant` records that a subject or a capability path may use a Vault reference under Policy.
- `VaultInjection` is the governed act of making secret material available through an approved path. It has a plan before the effect, the backend resolution and the delivery to the target, and a receipt only after successful completion.
- `VaultInjectionPlan` is the durable, non-secret plan for one approved injection path, written before the effect. It records the intended visibility, target, expiry behavior, revocation behavior, redaction and required backend capability. It does not prove that material was resolved or injected, and it does not authorize use.
- `VaultInjectionReceipt` is the durable, non-secret fact that one planned injection completed successfully. It records the completion lineage and redacted outcome metadata.
- `VaultUse` is the durable, non-secret evidence of one attempt to resolve material from the backend. It records success or a typed, redacted failure. It is not authorization and does not prove that delivery to the target completed.
- `VaultAudit` is a reserved name for a future combined audit view of Vault activity. Until a design adds it, the evidence is `VaultUse` and the audit events that [Evidence](evidence.md) owns.

These are record families, not field lists; the record schemas own the exact non-secret fields.

## Authority And Projection Boundaries

- Core MUST use `VaultReference` metadata as the durable identity and scope authority for a secret reference. The Vault backend separately owns the secret material, its versions, its revocation and its integrity facts. (`A-VLT-2`; tier 1; enforced by: review)
- `VaultGrant` is the durable use authority that Policy produces. Every use MUST validate the active grant, the reference, the actor, the target, the lifetime and the injection path at the governed effect boundary. (`A-VLT-3`; tier 1; enforced by: review)
- Plans, receipts, `VaultUse` records and audit events are durable, non-secret records and evidence. They MUST NOT create, extend, restore or replace a grant. (`A-VLT-4`; tier 1; enforced by: review)
- The identity, original intended effect, target, grant lineage and creation fact of a plan are immutable. The identity, successful completion fact, original plan and grant lineage, target execution lineage and completion time of a receipt are immutable. Lifecycle fields, such as the plan status or the receipt revocation status, are mutable views over those facts; they MUST NOT rewrite history, retract a completion or claim that already exposed material was recalled. (`A-VLT-5`; tier 1; enforced by: review)
- App API, command-line, Web, Agent Environment Package, Workspace export and runtime backend representations are projections. They MUST keep these meanings, MUST redact secret material and backend-private locators, and MUST NOT become a second authority. (`A-VLT-6`; tier 1; enforced by: review)

## Lifecycle And Failure Semantics

- A reference becomes usable only after the backend has accepted its material and Core has a matching, active, non-secret `VaultReference`. Missing or contradictory backend and Core facts MUST fail closed. (`A-VLT-7`; tier 1; enforced by: review)
- A grant MAY be created only for an active reference under Policy. A revoked, expired, imported-history, wrong-scope or wrong-target grant MUST NOT authorize an injection. (`A-VLT-8`; tier 1; enforced by: review)
- Core MUST create the plan after it validates the intended target and visibility, and before it resolves material or delivers it. A plan stays a description of intent even when a later step fails. (`A-VLT-9`; tier 1; enforced by: review)
- Backend resolution records one `VaultUse` success or typed failure. If authorization, resolution or delivery fails, no receipt is created, and success MUST NOT be inferred from the plan. (`A-VLT-10`; tier 1; enforced by: review)
- Core MUST create a receipt only after the planned delivery completes successfully. If completion cannot be proved after an interruption, the state is unknown, not successful: no receipt is fabricated, the affected runtime state is inspected or torn down at its own lifecycle boundary, and any later attempt needs current authority. (`A-VLT-11`; tier 1; enforced by: review)
- Rotation MUST keep the reference identity, create a new backend material version and make that version current. A bounded backend grace period MAY keep an explicitly requested earlier version resolvable; after the grace period it fails as expired. Existing plans, receipts and use evidence stay immutable history and do not select the new version. (`A-VLT-12`; tier 1; enforced by: review)
- Revocation MUST block future material resolution at once. It can advance dependent plans and receipts without changing their original facts. Gateway and helper authority ends at the applicable attempt or grant fence without stopping the Sandbox, and a fence does not recall a credential that a helper already returned. Direct exposure with no current end stays exposed and can stay marked as a stale session; revocation for cause and a narrower audience need physical containment by the runtime owner. (`A-VLT-13`; tier 1; enforced by: review)
- Grant, plan, receipt and material expiry MUST be enforced when the governed boundary evaluates them. A stored expiry time or status does not mean that a background transition exists; an expired fact fails closed even when its stored status has not changed. (`A-VLT-14`; tier 1; enforced by: review)
- A missing reference, grant, plan, material version or required lineage, a stale or contradictory record, a locked or unavailable backend, an expired version or a revoked reference MUST produce a typed, redacted failure. A failure MAY produce `VaultUse` and audit evidence, but never a successful receipt or an implicit repair. (`A-VLT-15`; tier 1; enforced by: review)
- A disagreement about backend integrity stays failed closed. Recovery MUST use an explicitly owned, reviewed cleanup or an ordinary new request; plans, receipts, use evidence and projections MUST NOT rebuild material, settle an unknown effect or repair backend state. (`A-VLT-16`; tier 1; enforced by: review)

## Injection Contract

- Secret values MUST be injected outside the agent prompt context. (`A-VLT-17`; tier 1; enforced by: review)
- Each concrete injection path MUST define where the secret is visible, how long it is valid, how it is revoked, which backend capability it needs, and which non-secret evidence it records. (`A-VLT-18`; tier 1; enforced by: review)
- Only credentials and permissions that carry authority use the credential-exposure checks; configuration and confidential content use their own audience and access checks. A mediated use MUST check the original open attempt, the authenticated run binding, the deadline, the current grant and the applicable material version before delivery. A refusal MUST carry no material. (`A-VLT-19`; tier 1; enforced by: review)
- A receipt MUST show its expiry time or indicate that none is recorded. It MUST show any recorded exposure class without exposing secret material. It MAY retain the original attempt and one exposure class. The class identifies a mediated handle, a short-lived token or direct bytes inside the guest. A receipt without credential-exposure metadata stays readable and does not prove that exposure ended. A historical exposure end time stays readable and gets no new writes, because a time stamp is not erasure. Receipt metadata MUST NOT grant authority to use material. (`A-VLT-20`; tier 1; enforced by: review)
- Revocation does not recall bytes copied outside the delivery target, stop the Sandbox or revoke the grant. Unknown exposure MUST count as exposed. An exposed Sandbox MUST NOT be reused warm, also after a restart. The runtime owner MUST refuse a launch that depends on a credential when it cannot enforce one-shot isolation. (`A-VLT-21`; tier 1; enforced by: review)
- Containment for cause MUST follow the retained exposure attempt and the physical creator of the Sandbox, also after a local member close removed the runtime binding. Missing or contradictory proof of a stop reports containment as unresolved; absent runtime metadata does not prove removal. (`A-VLT-22`; tier 1; enforced by: review)
- Core MUST NOT treat Vault ciphertext, authenticated backend metadata or the external master key as ordinary Workspace storage. (`A-VLT-23`; tier 1; enforced by: review)

## Invariants

- Secret values MUST NOT appear in prompts, agent configuration or setup records, agent catalog entries, agent, deployment or container manifests, container images or other release artifacts, Item payloads, knowledge entries, context packages, protocol errors, ordinary Workspace files, logs for product surfaces, Sandbox summaries or capability-call audit records. (`A-VLT-24`; tier 1; enforced by: review)
- A Vault reference MUST be a non-secret, stable reference, never encoded secret material. (`A-VLT-25`; tier 1; enforced by: review)
- Vault use MUST be auditable by reference, scope, actor context and injection path, without recording the secret value. (`A-VLT-26`; tier 1; enforced by: review)
- A plan MUST exist before its effect and MUST NOT be read as evidence that injection happened. A receipt MUST exist only for a successfully completed injection. A `VaultUse` record MUST record backend resolution success or a typed failure and MUST NOT become use authority or proof of delivery. (`A-VLT-27`; tier 1; enforced by: review)
- The injection boundary is the same for every deployment shape: desktop-embedded, server, container, remote and managed. Secret values MUST stay in a Vault backend or a Core-controlled injection path, and agents MUST receive credentials only through an approved injection path, such as a gateway, a proxy or an adapter. A deployment shape, release artifact, container image or operator procedure MUST NOT require a secret value in a prohibited surface; a shape that seems to need it is unsupported until an injection path covers it. (`A-VLT-28`; tier 1; enforced by: review)
