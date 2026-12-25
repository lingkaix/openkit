---
status: Accepted
---
# Identity Model

This document owns Users, Workspace memberships, authentication sessions, Tokens, invitations, automation identities, integration identities, and the actor reference that the other aspects attach to work and history.

Identity answers who or what is acting. Permission answers whether that actor may perform an action. The two are related, but they are separate models: [Policy](policy.md) owns permission.

This document does not own authorization policy or permission decisions ([Policy](policy.md)), audit record shape ([Evidence](evidence.md)), secret material ([Vault](vault.md)), the data that a Workspace owns ([Storage](storage.md)), or exact record fields and wire values (the protocol and API schemas). Sign-in, invitation and profile endpoints are projections of these concepts, not their definition.

## Principles

- Identity names the actor; it never decides permission.
- Workspace membership is the bridge between an account and the work in a Workspace.
- Every human, Token, automation and integration that causes work carries an explicit actor reference.
- Raw credential material stays in the Vault or in the authentication backend, never in identity summaries or in ordinary protocol records.
- OpenKit-authored records and Core text use the identity names defined here, whatever names an authentication library uses inside.

## Core Concepts

- `User` is the one record family for a human subject. An account-backed human and the implicit local human are both ordinary Users; the local human is not a separate identity type.
- A User is also the subject of personal preferences: a personal choice of Agent, profile, logical model or internal-role setting. A personal preference applies to that User in the addressed Workspace, wins over the Workspace and Server defaults for that User, and never changes either shared scope. [Core Concepts](core-concepts.md) owns the precedence between scopes; Identity owns the User as the subject and the attribution of the preference.
- `WorkspaceMember` is the membership of one User in one Workspace. An agent principal is not a membership today, but membership design must allow agent members: an agent that joins a Workspace, including a Worker and the Coordinator, is expected to become a member with its own permission scope under Policy.
- `Role` is a named grouping of members or policy. Policy owns what a Role means.
- `AuthSession` is a client or login session. OpenKit-authored text never calls it only "Session", because Channel sessions and other session-like concepts exist.
- An AuthSession may carry a non-secret reference to a Token from which it derives authority. The AuthSession stays the authenticating credential, and its use does not count as a presentation of the referenced Token.
- `Token` is a credential that a client, integration, automation, agent or bridge uses to authenticate to Core or to another OpenKit service.
- `Invitation` is a pending request for a User to join a Workspace.
- `AutomationIdentity` is a non-human actor that triggers work under a declared owner or policy context. It has no credential and no membership of its own unless an accepted design adds them. A recurring instruction acts as an AutomationIdentity bound to one responsible User and checks current Policy; its trigger permissions and its activity history create no credential and no membership.
- `IntegrationIdentity` is the identity of an external system, for example a webhook source, a repository app, a provider integration or an MCP client. It MAY belong to a User and span Workspaces. Its current Token restrictions and Policy decide its authority.
- `ActorRef` is the stable, non-secret summary of an actor that shared history and governed actions carry. A human actor is its own responsible User. An agent, automation, integration or system actor also names its responsible User when one exists. Credential kind and ID, channel, display name and email are request or audit details, not part of the ActorRef. The protocol schema owns its exact fields.
- An AutomationIdentity is the subject that acts. A `TriggerSource` ([Core Concepts](core-concepts.md)) is the event or mechanism that caused a Turn or an input. They are different concepts.

## Account Creation

- By default, account creation MUST require an administrator action or an invitation to register. Open self-registration MUST require an operator opt-in. (`A-IDN-1`; tier 1; enforced by: `apps/nanocore/src/contract/accounts-need-an-admission.test.ts` cases "is refused without an invitation, while open registration is off", "is created once by a current invitation, and gives no access to a Workspace" and "is refused after its invitation expires", review)
- An invitation to register admits account creation only: it MUST NOT require or grant Workspace membership. (`A-IDN-2`; tier 1; enforced by: `apps/nanocore/src/contract/accounts-need-an-admission.test.ts` case "is created once by a current invitation, and gives no access to a Workspace")
- Every new account MUST receive the ordinary [User baseline](policy.md#user-baseline-and-restricted-users). (`A-IDN-3`; tier 1; enforced by: review)

### Inbound Credentials

- Every inbound credential MUST select exactly one principal and MUST NOT add authority. (`A-IDN-4`; tier 1; enforced by: review)
- A Token MUST bind to exactly one principal and MUST keep the principal binding that it was issued with. Its scope and its binding are mandatory restrictions in addition to [Policy](policy.md). (`A-IDN-5`; tier 1; enforced by: `apps/nanocore/src/contract/tokens-keep-their-limits.test.ts` cases "acts only in the Workspaces that it names, also after a crash" and "is replaced by a rotation with the same limits, and ends at once without a grace period", review)
- The principal of a child credential acts on behalf of its issuer and MUST NOT have more authority than the issuer has. Verification MUST require every issuer in the chain to be active, so revoking or disabling an issuer also stops every credential below it. (`A-IDN-6`; tier 1; enforced by: `apps/nanocore/src/contract/access-ends-at-once.test.ts` case "refuses every session and Token of a disabled User", `apps/nanocore/src/auth/mcp-client-access.test.ts` cases "refuses an inactive intermediate credential or disabled terminal issuer despite remaining grants" and "requires every issuer Kernel, not just the immediate issuer or terminal User", review)
- All inbound credential kinds, including the User's own AuthSessions and run credentials, MUST appear in one management list, with issuance, listing, rotation, revocation and expiry as each kind supports. (`A-IDN-7`; tier 2; enforced by: `apps/nanocore/src/contract/tokens-keep-their-limits.test.ts` case "ends after the grace period of its rotation", review)
- A durable credential secret MUST stay opaque, be stored only as a hash and be verified online. (`A-IDN-8`; tier 1; enforced by: `apps/nanocore/src/contract/tokens-keep-their-limits.test.ts` case "is shown once, and never in a later reply, in the process output or in a stored file", review)
- A Sandbox credential MUST be short-lived, bound to one run and held only in memory; the end of the run revokes it. (`A-IDN-9`; tier 1; enforced by: review)
- A Channel participant MUST be identified through the verified sender identity and MUST NOT receive a Token. An external-person principal MUST NOT have a default grant. (`A-IDN-10`; tier 1; enforced by: `apps/nanocore/src/contract/discord-speaks-only-for-its-paired-person.test.ts` cases "has no effect unless Discord signed exactly this text for this application just now" and "has only the access that its paired person has now", review)
- A request with no applicable authority from membership or from an administrator MUST use a Workspace resource only through an [External Share](policy.md#external-shares). The credential still selects the principal and its attribution, and all other restrictions still apply. (`A-IDN-11`; tier 1; enforced by: review)
- The [Control Kernel](architecture.md) owns account sign-in and current Token revocation. Both MUST stay available when the communication owner or a backend owner is unavailable, so that a credential can always be stopped. (`A-IDN-12`; tier 1; enforced by: review)
- A Channel effect MUST have proof that the Channel binding is current, and proof of disclosure when the effect requires it; [Communication](communication.md) owns that proof. A ledger restored from a backup does not prove that a binding is still current. (`A-IDN-13`; tier 1; enforced by: `apps/nanocore/src/contract/discord-speaks-only-for-its-paired-person.test.ts` case "shows and changes nothing for an account that is not paired, or no longer paired", review)

Outbound secrets stay in the [Vault](vault.md). The [Security](security.md) charter coordinates these credential rules.

### Implicit Local Human

A local deployment has one implicit local human, who acts without signing in. The local human is one ordinary User in the same User authority as every other User, with no separate lifecycle.

- A fresh local deployment allocates the local User ID once, inside the normal single-writer initialization and User transaction. Every local consumer (actor attribution, ownership, the personal Workspace and recovery) MUST resolve that recorded User. A fixed text value or a separate lookup registry gives no identity authority. (`A-IDN-14`; tier 2; enforced by: review)
- A restart MUST find exactly one consistent recorded local User and reuse its ID. Updates, the disabled state and retained history keep that identity. On an initialized deployment, a missing or ambiguous local User stops the local-identity startup phase before recovery; startup MUST NOT create a replacement or select an unrelated User. (`A-IDN-15`; tier 1; enforced by: review)
- Only the fresh-deployment initialization permits the first allocation. An empty lookup on a used deployment does not prove a fresh deployment; when existing records cannot prove it, startup MUST fail closed. This rule adds no initialization marker and no registry. (`A-IDN-16`; tier 1; enforced by: review)
- A server deployment MUST NOT create an implicit local User. An explicitly authorized reset before the stable release MAY initialize a fresh local deployment; a startup failure gives no reset authority. Demo records and tests use their own canonical IDs; these MUST NOT become product defaults. (`A-IDN-17`; tier 1; enforced by: review)

A contract test for these promises checks one allocation, the same identity after reopen, unchanged local permissions, and the refusal of a missing or duplicate local User after initialization.

## User and Membership Lifecycle

- A User is active or disabled. A disabled User MUST keep its stable identity and all historical references, and MUST NOT get new authentication or new authority. Re-enabling a User or deleting a User record needs an accepted design first, because history and ownership refer to the User. (`A-IDN-18`; tier 1; enforced by: `apps/nanocore/src/contract/access-ends-at-once.test.ts` case "refuses every session and Token of a disabled User", review)
- A removed membership MUST stay as a durable record that denies new Workspace authority and keeps the historical relationship. Discovery, import and other projections MUST NOT create a missing membership or revive a removed one. Only an explicit authorized operation MAY reactivate a membership; it updates the canonical membership record and keeps its history. (`A-IDN-19`; tier 1; enforced by: `apps/nanocore/src/contract/access-ends-at-once.test.ts` cases "refuses a removed member from the next request on and keeps everyone else" and "refuses a member who left", review)
- A pending invitation is not a membership and MUST NOT grant Workspace authority. (`A-IDN-20`; tier 1; enforced by: `apps/nanocore/src/contract/access-ends-at-once.test.ts` case "gives an invited person nothing before that person accepts")

## Workspace Membership

Workspace membership is the default bridge between identity and the work in a Workspace. Every shared Workspace can answer: which Users belong to it, which policy attributes they have, which invitations are pending, which Tokens or automations can act in it, and which User or automation caused a Turn, an approval, a Vault use or a capability call.

- Workspace ownership is a distinct lifecycle and recovery relationship. It MUST NOT grant a higher tier of ordinary operation permission, with one exception: the withdrawal of the secrets and grants of that Workspace ([Policy](policy.md#workspace-membership-baseline)). [Storage](storage.md#layer-1-system-state-and-work-data) owns the independence of Workspace data from its human owner. (`A-IDN-21`; tier 1; enforced by: `apps/nanocore/src/contract/stored-secrets.test.ts` case "lets the Workspace owner and an administrator withdraw Workspace secrets and grants while refusing a member and the owner of another Workspace", review)
- The owner MUST also have an active membership. Ownership is stored once, and owner authority is derived from it; it is not a second, mutable membership role. Disabling a User MUST keep that User's ownership for an explicit administrator recovery and MUST NOT delete a Workspace. A future design that deletes Users MUST transfer ownership first or fail. (`A-IDN-22`; tier 1; enforced by: `apps/nanocore/src/contract/workspaces-keep-one-active-owner.test.ts` cases "keeps its owner when that person leaves or is removed" and "has an active owner whichever of a transfer and a removal of the same person is first", review)

## Invariants

- An identity record MUST NOT be treated as a permission decision. (`A-IDN-23`; tier 1; enforced by: review)
- Workspace content access MUST come only from a current permission evaluation of an active membership, or of a currently usable administrator credential under the [administrator eligibility](policy.md#administrator-eligibility) rule. File presence, a link that a User owns, an invitation, or an administrator Token that is neither the administrator's current Web session nor a presented administrator bearer gives no authority. The original owner of a private conversation keeps it for attribution, and that ownership does not exclude an eligible administrator credential. A member or an administrator MAY share one exact resource outward through an [External Share](policy.md#external-shares): the outside audience acts only under that share and gains no membership, and the resource stays owned by its Workspace. (`A-IDN-24`; tier 1; enforced by: `apps/nanocore/src/contract/access-ends-at-once.test.ts` case "refuses a removed member from the next request on and keeps everyone else", `apps/nanocore/src/contract/private-threads-stay-private.test.ts` case "is readable for a current administrator, who does not become a member", review)
- Deployment recovery authority MAY change ownership or membership through an explicit, audited recovery operation. When the operation recovers a resource that another User deleted, it records the administrator as the actor, and the resource returns to its original owner. An explicit access-recovery operation can add or transfer membership to the administrator, and it records the administrator as the actor. (`A-IDN-25`; tier 1; enforced by: `apps/nanocore/src/contract/administrative-acts-are-recorded.test.ts` case "names both the person who acted and the person affected, once for each request", review)
- A transfer of Workspace ownership MUST keep the Workspace identity and history. (`A-IDN-26`; tier 1; enforced by: `apps/nanocore/src/contract/workspaces-keep-one-active-owner.test.ts` case "keeps its identity and content when its ownership moves to another member")
- A human, agent, automation or integration action in a Workspace MUST keep an ActorRef wherever attribution must explain who or what caused it. (`A-IDN-27`; tier 1; enforced by: `apps/nanocore/src/contract/administrative-acts-are-recorded.test.ts` cases "names both the person who acted and the person affected, once for each request" and "names the person who changed a credential or a stored secret, without its value, also after a crash", review)
- Credential scope, Token binding, the applicable membership or a currently usable administrator credential, and current permission MUST all be evaluated at request time. For an ordinary caller, no single fact is enough. The administrator eligibility rule MUST NOT make a revoked, expired or read-only credential enough, and MUST NOT skip the authority object that an effect requires. (`A-IDN-28`; tier 1; enforced by: `apps/nanocore/src/contract/access-ends-at-once.test.ts` cases "refuses every session and Token of a disabled User", "refuses a revoked Token and keeps the other credentials of its owner", "refuses an expired Token", "refuses an ended Web session and keeps the other sessions of that person" and "counts for every request that is sent after it: $event", review)
- A raw Token secret MUST NOT be exposed after issuance, in identity records, Item payloads, audit records or protocol summaries. (`A-IDN-29`; tier 1; enforced by: `apps/nanocore/src/contract/tokens-keep-their-limits.test.ts` case "is shown once, and never in a later reply, in the process output or in a stored file")
- Automation and integration identities MUST stay distinguishable from trigger sources. (`A-IDN-30`; tier 2; enforced by: review)
- A User preference MUST stay attributable to one User and, when it depends on a Workspace, to one Workspace. It MUST NOT change or impersonate shared Workspace or Server configuration. (`A-IDN-31`; tier 1; enforced by: review)
