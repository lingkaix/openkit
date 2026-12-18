---
status: Accepted
id: external_shares
date: "2026-12-18"
level: L2
decider: engineer
ruling: ENG-EXTERNAL-NOT-MEMBER-1218, ENG-EXTERNAL-LAND-1218, ENG-SIGNUP-INVITE-1218, ENG-RESTRICTED-USER-POLICY-1218, ENG-PERSONAL-WS-CONVENIENCE-1218, ENG-FEEDBACK-ANY-SIGNED-IN-1218, ENG-PUBLISH-URL-1218, ENG-SHARE-OWNERSHIP-1218
discussion: "Engineer and SUPERVISOR, 2026-12-18, feedback intake and outside access"
supersedes: none
---

# Give Outsiders Exact Access Without Membership

## Question

How do people without membership or administrator authority (feedback submitters, signed-in Users of the deployment, MCP clients with a User Token, viewers of a shared form or Artifact) use one exact resource?

## Options

1. Add them as members and narrow the member baseline per resource. Rejected: membership grants the full ordinary operation set (`docs/core/policy.md` Initial Workspace Membership Baseline), and ENG-EXTERNAL-NOT-MEMBER-1218 rules that outsiders are not members.
2. Add a guest role or a separate access store. Rejected: it adds a second authorization model, which the membership baseline forbids ("do not add a Light App authorization model").
3. Make the outside access a Server Policy statement of the creator. Rejected by ENG-SHARE-OWNERSHIP-1218: sharing is an act of a member or administrator and ownership stays in the Workspace; a delegated statement would also end when its author leaves.
4. Let a member or administrator share one exact resource outward as a Workspace-owned resource fact that Policy evaluates, with an audience separate from the operations. Chosen.

## Criteria

Engineering Doctrine D-P6 (one writer and one home per fact: the share lives in its Workspace) and D-P15 (fail closed on uncertain authority: unverifiable credentials and unprovable authorship are refused); ENG-EXTERNAL-NOT-MEMBER-1218 (outsiders are not members), ENG-SHARE-OWNERSHIP-1218 (direct access stays membership or administrator authority; ownership stays in the Workspace), ENG-EXTERNAL-LAND-1218 (use the existing Policy Kernel; record a signed-in identity when present), ENG-FEEDBACK-ANY-SIGNED-IN-1218, ENG-PUBLISH-URL-1218. Discussion locator: SUPERVISOR decision log 2026-12-18 rows 11:10Z to the ENG-SHARE-OWNERSHIP-1218 row.

## Choice

An External Share opens one exact resource and operation set to an audience: named Users, any signed-in User, or link holders. The Workspace owns the share and the resource; the share survives its creator's departure, and a member with authority or an administrator revokes it. A Share Link is the one URL form for Artifacts, Light App forms and Light App views. The first required case is a shared feedback form that any Web-signed-in User and any MCP client with that User's own Token can use without membership, reading only that User's reports. Registration is by invitation by default and new accounts get the ordinary User baseline. A restricted User is a Policy state. The automatic personal Workspace is a convenience for Users who may create Workspaces.

## Premises

A-1. Members of a Workspace are eligible for its full ordinary operation set, so membership cannot express "submit one form".

A-2. In the current product every authenticated User receives a personal Workspace and the identity operations at login, so authentication alone must not be the outsider boundary.

## Effects

- `docs/core/policy.md`: new sections User Baseline And Restricted Users, External Shares and Share Links; external audience subject; one invariant that a share supplies only its outward projection.
- `docs/core/identity.md`: account creation by an administrator or an invitation to register (which grants no membership), open self-registration off by default, new accounts get the ordinary User baseline (link to Policy); a request with no applicable membership-derived or administrator authority uses a resource only through an External Share; the content-access invariant adds the outward-sharing sentence.
- `docs/core/work-model.md`: the personal Workspace is a convenience for Users who may create Workspaces; an Artifact reaches outsiders only through an External Share.
- `docs/core/generative-apps.md`: Light App forms and views reach outsiders only through an External Share; Observable Conformance states the shared feedback form case.
- `docs/core/README.md`: term index row for `policy.md`.

## Reasoning

One Workspace-owned share with a separate audience covers named Users, any signed-in User and link holders without a guest role, a rule language or a second authorization store, and keeps the direct-access rule unchanged. Per-quantity Budgets bound the capacity share traffic consumes. Later items: ActorRef kinds and Policy subject selectors for anonymous and external-person audiences are additive format changes; the anonymous link audience needs edge rate limits.
