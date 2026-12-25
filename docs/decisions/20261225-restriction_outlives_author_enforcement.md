---
status: Accepted
id: restriction_outlives_author_enforcement
date: "2026-12-25"
level: L1
decider: Track T6 primary
ruling: "SUP-RESTRICTION-STAYS-1225 of 2026-12-25: enforce A-POL-93 through one shared per-statement author-authority rule across every Policy evaluation and interception point"
discussion: "Completion of A-POL-93 author-authority enforcement across Workspace Policy, Policy Kernel prohibitions, required gates, and human Tool and Action conditions (restriction-outlives-author-1225)"
supersedes: none
---
# Enforce one per-statement author-authority rule across all Policy enforcement points

## Question

How should every Policy evaluation and interception point apply `docs/core/policy.md` (`A-POL-93`) when one statement's author no longer holds current authority, without dropping active restrictions, keeping invalid permissions, blocking unrelated Workspace operations, or masking authority read failures?

## Options

- Keep separate per-site author-authority checks across Workspace Policy loading, Kernel prohibition compilation, binding selection, and Tool/Action condition filtering. Rejected. Separate checks drift between sites and either fail open on restrictions or reject whole documents when one statement's author changes (`D-P8`, `D-P15`, `S-1`).
- Centralize the statement classification and per-statement author-authority rule in `apps/nanocore/src/policy/default-policy.ts` (`isPolicyRestriction`, `statementAuthorApplies`, `filterPolicyByAuthorAuthority`) and route every Policy consumer through that single rule while letting authority read errors propagate unchanged. Chosen.

## Criteria

Engineering Doctrine `D-P8`, `D-P15`, and `RT-1`; `AGENTS.md` `S-1`, `S-2`, and `Q-2`; `docs/core/policy.md` (`A-POL-93`).

## Choice

1. **Single per-statement rule (`apps/nanocore/src/policy/default-policy.ts`).** `isPolicyRestriction` identifies every restriction (`managed-boundary`, `binding` with `mode: 'gate'`, and `permission` with `effect !== 'allow'`). `statementAuthorApplies` keeps restrictions active regardless of author authority loss and requires a current human author for every other statement. `filterPolicyByAuthorAuthority` filters active non-restrictive statements per statement while leaving restrictions and the rest of the document intact. Errors thrown while reading authority are never caught and remain explicit errors.
2. **Unified enforcement across all consumers.** `readCurrentWorkspacePolicy` (`apps/nanocore/src/auth/operation-authorizer.ts`), Policy Kernel evaluation (`apps/nanocore/src/policy/workspace-access.ts`), binding selection and human Tool/Action conditions (`apps/nanocore/src/policy/statements.ts`, `apps/nanocore/src/policy/action-conditions.ts`, `apps/nanocore/src/runtime/worker-tools.ts`), deterministic participant authorization (`apps/nanocore/src/vault/workspace-vault-policy.ts`, `apps/nanocore/src/vault/vault-operation-implementations.ts`), and self-restriction preservation (`apps/nanocore/src/policy/configuration.ts`) all apply the single rule directly, removing separate site-specific `authorCurrent: () => true` overrides and whole-document throws.
3. **Complete author-fact snapshots for governed Workspace Policy and Vault reviews.** `apps/nanocore/src/policy/resource-policy-requests.ts` and `apps/nanocore/src/vault/vault-grant-requests.ts` merge `policyAuthorFacts` into their off-Main authority snapshots so current authorized humans can inspect, update, or withdraw a Workspace Policy after another author's authority ends.
4. **Interim limit closed.** This change completes `A-POL-93` across every enforcement point, removing the interim coverage limit recorded in `docs/decisions/20261225-policy_restrictions_outlive_author.md`.

## Premises

1. Losing authority must only remove permissions and never widen access by dropping restrictions or stop unrelated work in the same Workspace.
2. An authority fact that cannot be read is distinct from lost authority and must continue to fail closed with an explicit error.

## Effects

- `docs/core/policy.md`, `A-POL-93`: enforced uniformly across every Policy evaluation, binding selection, and condition consumer; removes the interim limit noted in `docs/decisions/20261225-policy_restrictions_outlive_author.md`.
- `apps/nanocore/src/policy/default-policy.ts`, `apps/nanocore/src/auth/operation-authorizer.ts`, `apps/nanocore/src/policy/workspace-access.ts`, `apps/nanocore/src/policy/statements.ts`, `apps/nanocore/src/policy/action-conditions.ts`, `apps/nanocore/src/policy/configuration.ts`, `apps/nanocore/src/policy/resource-policy-requests.ts`, `apps/nanocore/src/runtime/worker-tools.ts`, `apps/nanocore/src/vault/workspace-vault-policy.ts`, `apps/nanocore/src/vault/vault-operation-implementations.ts`, and `apps/nanocore/src/vault/vault-grant-requests.ts`: adopt the single per-statement author-authority rule and complete Policy author snapshots.

## Reasoning

Evaluating each statement through one shared rule guarantees that permissions authored by someone without current authority end immediately while restrictions remain in force until a current authorized human changes or withdraws them, without disabling other Threads, Vault operations, or Policy updates in the same Workspace.
