---
status: Accepted
---
# Identity Model

This document defines OpenKit identity semantics.

This document owns users, workspace memberships, authentication sessions, tokens, invitations, automation identities, integration identities, and the actor context that other core aspects use.

This document does not own authorization policy, permission decisions, audit projection shape, App API auth endpoints, auth-provider table layout, OAuth provider payloads, secret material, or workspace data ownership.

Identity answers who or what is acting. Permission answers whether that actor may perform an action. The two are related, but they are not the same model.

## Purpose

OpenKit supports both single-user local operation and shared server workspaces with invitations, policy attributes, tokens, automations, and external integrations.

The identity model provides stable names for the actors and credentials that appear in ownership, audit, permission, usage, and protocol records.

## Principles

- Identity answers who or what is acting; permission answers whether that actor may perform an action.
- Workspace membership is the bridge between account-level identity and workspace-scoped work.
- Tokens, automations, integrations, and human users must all have explicit actor context when they cause work.
- Implementation auth libraries may use their own table names, but core docs and OpenKit-authored records should use the conceptual identity names defined here.
- Raw credential material belongs to the vault or auth backend, not identity summaries or normal protocol records.

## Boundary

Identity owns authentication subjects and membership relationships.

Permission owns authorization policy and decisions.

Audit records preserve identity context for later review.

App API may expose sign-in, invitation, and profile endpoints, but those endpoints are implementation projections.

## Core Concepts

`User` is Core's canonical human-subject record family. Account-backed humans and the implicit local human use the same family; `kind = local` is an implementation projection for the implicit local human, not a distinct identity type.

User is also the subject of personal persistent preferences. A personal Agent, profile, logical-model, or applicable internal-role preference is scoped to that User and the addressed Workspace, wins over the Workspace and Server defaults for that User, and never rewrites either shared scope. Core Concepts owns the cross-scope precedence and composition relationship; Identity owns the User subject and attribution of the preference.

`WorkspaceMember` is a user's membership in one workspace. An agent principal is not a membership row. The accepted direction is that an agent woken into or joining a Workspace, including a worker and the product Coordinator, also becomes a member with its own permission scope under the Policy Kernel, so membership design must not preclude agent members.

`Role` is a named membership or policy grouping. Role semantics belong to permission policy.

`AuthSession` is a client or login session. OpenKit-authored records must not call this concept just `Session`, to avoid collision with `ChannelSession` and other session-like concepts.

`Token` is a credential used by a client, integration, automation, agent, or bridge to authenticate to Core or another OpenKit service.

An `AuthSession` may carry a non-secret derived-authority Token reference when an owning authentication specification authorizes it, but the session remains the authenticating credential and the referenced Token's presentation evidence must not be updated.

`Invitation` is a pending request to join a workspace.

`AutomationIdentity` is a non-human actor that can trigger work under a declared owner or policy context. The concept alone does not define a token-issuance or Workspace-membership contract; any such contract requires a separate owning specification. A recurring instruction may realize that identity by binding to one responsible user and checking current Policy; derived trigger permissions and activity history do not create independent credentials or membership.

`IntegrationIdentity` is an external system identity such as a webhook source, repository app, provider integration or MCP client. It MAY be User-owned and span Workspaces. Current Token restrictions and Policy determine its authority.

`ActorRef` is the stable, non-secret identity summary attached to shared history and governed actions. It is a closed tagged union: a human actor carries `kind=user` and its stable `id`, and that same ID is the responsible user by definition; an `agent`, `automation`, `integration`, or `system` actor additionally carries nullable `responsibleUserId`. This avoids duplicating a human identifier in two fields and keeps the complete invariant representable in the canonical protocol schema and its generated representations. Credential kind, credential ID, channel, display name, and email are request or audit projections rather than part of the stable actor reference.

A new account is created by an administrator or through an invitation to register. An invitation to register admits account creation only; it neither requires nor grants Workspace membership. Open self-registration is a deployment option and is off by default. Every new account receives the ordinary [User baseline](policy.md#user-baseline-and-restricted-users).

These are conceptual record families, not a complete field list.

### Inbound Credentials

Every inbound credential MUST select exactly one principal and MUST NOT add authority. A Token MUST bind to exactly one principal; scope and binding remain mandatory restrictions alongside [Policy](policy.md). A child credential's principal acts on behalf of its issuer under Policy's intersection. Verification MUST require every issuer in the chain to remain active, so revocation and disabling cascade.

All inbound credential kinds MUST appear in one management list and surface for their supported issuance, listing, rotation, revocation and expiry operations, over their existing stores. This includes the User's own AuthSessions and run credentials. Durable credential secrets MUST remain opaque, hashed and verified online. Sandbox credentials MUST stay short-lived, run-bound and in memory; ending the run revokes them. Existing User Tokens retain their principal binding.

Outbound secrets remain in [Vault](vault.md). Channel participants map through the verified sender identity and receive no Token. External-person principals have no default grant. A request with no applicable membership-derived or administrator authority uses a Workspace resource only through an [External Share](policy.md#external-shares); the existing intersection checks still apply, and the credential still selects the principal and its attribution. The [Security](security.md) charter coordinates these rules.

The [Control Kernel](storage.md#server-storage-owners) owns account-backed sign-in and current Token revocation. Those operations MUST remain available when the communication or backend owner is unavailable. [Communication](communication.md#common-channel-contract) proves the current binding for a channel effect and the disclosure when the effect requires one. A valid kernel ledger does not establish restored binding currentness.

### Implicit Local Human

The implicit local human is one ordinary canonical User in the existing Core users authority. A fresh local deployment allocates its `usr` UUIDv7 once under the existing single-writer initialization and User transaction boundary. Local actor, ownership, personal-Workspace and recovery consumers resolve that recorded User. A fixed textual singleton or separate lookup registry supplies no identity authority.

Restart requires exactly one consistent recorded local User and reuses its ID. Updates, disabled state and retained history preserve that identity under the existing User lifecycle. Missing or ambiguous local authority on an initialized deployment fails the critical local-identity phase before recovery. Startup must not mint a replacement or select an unrelated User.

Only the existing fresh-deployment initialization boundary permits first allocation. An empty lookup on a used deployment does not prove that boundary. If existing authority cannot prove fresh initialization, fail closed. This rule creates no initialization marker or durable registry.

Server mode creates no implicit local User. An explicitly authorized pre-stable reset may initialize a fresh local deployment; startup failure grants no reset authority. Demo Workspace and Thread records use fixture-owned canonical allocations. Tests may inject canonical IDs without making them product defaults. Acceptance requires one allocation, stable identity after reopen, unchanged local permissions, and refusal of missing or duplicate authority after initialization. There is no separate local-identity lifecycle.

## Typical Record Areas

`User` record areas include stable identity, `kind` (`local` only for the implicit local-human projection or `human` for an account-backed human), display name, contact handles, status, creation time, last activity time, and profile metadata. Both `kind` values remain projections of the same Core `User` family.

The current User lifecycle has exactly these status values:

```text
active
disabled
```

`disabled` preserves the stable User identity and historical references while denying new authentication and authority. The lifecycle exposes no re-enable or hard-delete transition; adding either requires an accepted owning specification before implementation.

`WorkspaceMember` record areas include workspace ID, user ID, membership status, policy attributes, invitation reference, joined time, removed time, and revision.

Workspace member status values may include:

```text
active
removed
```

`removed` is a durable membership tombstone that denies new Workspace authority while preserving the historical edge. Discovery, import, and other projections MUST NOT synthesize a missing membership or implicitly revive a removed membership. Reactivation requires an explicit authorized operation that updates the canonical membership record and preserves its history.

`AuthSession` record areas include user ID, client or channel summary, issued time, last seen time, expiration time, revoked time, and status.

Auth session status values may include:

```text
active
expired
revoked
```

`Token` record areas include token ID, owner identity, scope, token type, issued time, expiration time, revocation time, rotation metadata, status, and optional non-secret selection metadata owned outside the credential secret. Token records must not expose raw token secret material after issuance.

Token status values may include:

```text
active
expired
revoked
rotated
```

`Invitation` record areas include workspace ID, inviter identity, canonical invitee user ID, proposed policy attributes, issued time, expiration time, accepted time, declined time, revoked time, and status. A pending invitation is not a membership and grants no Workspace authority.

Invitation status values may include:

```text
pending
accepted
revoked
declined
```

`AutomationIdentity` record areas include workspace ID, owner identity, automation name, trigger permissions, status, created time, disabled time, and last trigger time.

`IntegrationIdentity` record areas include workspace ID, provider or integration name, external subject summary, allowed trigger sources, token references, status, created time, and last activity time.

Status values for a recurring-schedule realization of `AutomationIdentity` may include:

```text
paused
active
deleted
```

Automation identity and trigger source are different concepts. `AutomationIdentity` is the subject that acts. `TriggerSource` is the event or mechanism that caused a turn or input.

## Workspace Membership

Workspace membership is the default bridge between identity and workspace-scoped work.

Every shared workspace must be able to answer:

- which users belong to a workspace
- which policy attributes they have
- which invitations are pending
- which tokens or automations can act in the workspace
- which user or automation caused a turn, approval, vault use, or capability call

Workspace ownership is a distinguished lifecycle and recovery relationship. It grants no higher ordinary operation-permission tier. It does not make the owner's user storage the parent of canonical workspace data, and changing the owner must not change workspace identity or move workspace-owned state.

The canonical owner must also have active membership. Ownership is stored once and effective owner authority is derived from that relationship rather than duplicated as a mutable membership role. Disabling a user preserves ownership for explicit administrator recovery and cannot cascade-delete a Workspace. Any future destructive user-deletion design must transfer ownership first or fail.

## Invariants

- Identity records MUST NOT be treated as permission decisions.
- Workspace content access MUST come from current permission evaluation of active membership or a currently usable administrator credential under the administrator eligibility rule in `docs/core/policy.md`. Filesystem presence, a user-owned link, an invitation, or an administrator Token that is neither the administrator's current Web session nor a presented administrator bearer supplies no authority. Private conversation ownership stays with the original owner for attribution and does not exclude that credential. A member or administrator MAY share one exact resource outward through an [External Share](policy.md#external-shares); the outside audience acts only under that share, gains no membership, and the resource stays owned by its Workspace.
- Deployment recovery authority MAY change ownership or membership through an explicit audited recovery operation. The administrator eligibility rule is owned by the Policy Model. When the operation recovers a resource another user deleted, it records the administrator as the actor and that recovered resource returns to its original owner. An explicit access-recovery operation may still add or transfer membership to the administrator, and that operation records the administrator as the actor.
- Workspace owner transfer MUST preserve workspace identity and history.
- Workspace-scoped human, agent, automation, and integration actions MUST preserve an `ActorRef` when attribution is required to explain who or what caused them.
- Credential scope, token binding, applicable membership or a currently usable administrator credential, and current permission MUST be evaluated at request time. For an ordinary caller, no one fact is sufficient by itself. The administrator eligibility rule does not make a revoked, expired, or read-only credential sufficient, and it does not skip a per-effect authority object.
- OpenKit-authored prose and concept names MUST use `AuthSession`, `ChannelSession`, or another prefixed term instead of the bare word Session. Audit `credentialKind` and the request actor's `kind` use the wire values `local`, `session`, and `token`. The value `session` is the syntax-required AuthSession discriminator defined with those values in `docs/core/evidence.md`. It does not name a bare Session concept.
- Raw token secret material MUST NOT be exposed after issuance through identity records, item payloads, audit records, or protocol summaries.
- Automation and integration identities MUST remain distinguishable from trigger sources.
- A User preference MUST remain attributable to one User and, when Workspace-dependent, one Workspace; it MUST NOT mutate or impersonate Workspace-shared or Server configuration.

## Related Docs

- `docs/core/core-concepts.md`
- `docs/core/policy.md`
- `docs/core/protocol.md`
- `docs/core/evidence.md`
