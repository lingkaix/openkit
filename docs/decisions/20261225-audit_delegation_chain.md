---
status: Accepted
id: audit_delegation_chain
date: "2026-12-25"
level: L2
decider: Format committee of CLEAN-BASE-1222 under the grant of the engineer
ruling: "ENG-FORMAT-GRANT-020-1224: format committee approval of dg02-audit-chain on 2026-12-25"
discussion: "Format committee review (28e5fe96 and 9967722a) of temp/conv-r0b/clean-base-1222/design-delegation-chain-1225.md; storage owner and Sprint K order agreement"
supersedes: none
---
# Record who handed on work in Audit events and Turns

## Question

How should `AuditEvent` and `Turn` record who handed work to a non-User actor so an Audit reader can trace the chain back to the responsible person without changing permission evaluation or breaking pre-update records?

## Options

- Repeat the acting actor as the first entry of the list. Rejected. Having two fields state the same actor allows them to disagree and duplicates `actor`.
- Add a copy of the chain onto `PermissionDecision`. Rejected. `PermissionDecision` already links to its Audit event through `auditEventId`, and Vault secret use resolves issue 1021 by populating the existing `permissionDecisionId` column on the `vault.resolve` Audit event.
- Backfill `[user]` when reading pre-update Audit events or finishing pre-update Turns. Rejected. A missing link on a pre-update non-User Turn or Audit event cannot distinguish direct human work from an unrecorded outside agent or automation, so backfilling would fabricate evidence.
- Add optional `delegatedBy` (1 to 8 `ActorRef` entries, nearest first, ending in one User) to `AuditEvent`, `Turn`, and `AgentEnvironmentPackage.scope`, backed by nullable `delegated_by_json` in all four `audit_events` tables and computed by one admission function in `apps/nanocore/src/auth/audit-attribution.ts`. Chosen.

## Criteria

Engineering Doctrine `D-P4`, `D-P6`, `D-P8`, and `D-P15`; `A-EVO-18`, `A-EVO-85`, and `A-STO-102`.

## Choice

1. **Evidence-only `delegatedBy` member.** `AuditEvent` and `Turn` carry an optional `delegatedBy` array of 1 to 8 `ActorRef` values ordered nearest first and ending in exactly one User. `actor` (or `triggerActor`) stays the actor that acted and is not repeated for itself, while the same configured agent ID may appear again when one run of an agent hands work to another run of that configured agent. Where `actor` or an earlier entry has a `responsibleUserId`, it must match the terminal User. `delegatedBy` is evidence and never authority: no permission check reads it. `onBehalfOf` names for whom something is done; `delegatedBy` names who handed it on. Who issued a credential is not who asked for the work, so credential issuers never enter `delegatedBy`.
2. **Written on every new non-User responsible act; absent keeps one meaning.** Every new `AuditEvent` or `Turn` whose actor is not a User and has a responsible User records `delegatedBy`, even when it has only `[user]`. When absent: for a User actor nobody handed it on; for an actor without a responsible User Core acted by its own rule; for any other actor the link was not recorded (such as pre-update records or Turns). Missing links are never filled in later and never stop work.
3. **Single attribution function and hand-over bound of 8.** `resolveDelegatedBy` in `apps/nanocore/src/auth/audit-attribution.ts` builds `delegatedBy` solely from verified admission and hand-over facts and attaches it beside `actorRef` in `AdmittedOperationContext`. Callers cannot supply `delegatedBy` (`TRUSTED_FIELDS` refuses it). Contradictions between verified facts fail closed at admission. The bound of 8 is checked once at hand-over before a new Turn starts (`delegation_depth_exceeded`, HTTP 409). Current single-flow shipping paths reach depth at most 4 (for example, a scheduled Automation poll Worker emitting an event handled by another Worker, or an outside agent starting a Worker that calls the Knowledge Manager), so the bound of 8 guards chained multi-hop hand-overs across agents, automations, and Workers.
4. **Retained storage, migrations, export, and display.** All four `audit_events` tables (`core`, `user`, `workspace`, and `app`) add nullable `delegated_by_json` via additive numbered migrations leaving existing rows untouched. `Turn` stores optional `delegatedBy` in its retained JSON payload, and `AgentEnvironmentPackage.scope` carries optional `delegatedBy` for running Workers. `readAuditEventRowV1` reads `delegated_by_json` by name and fails closed on damaged JSON or invalid shapes without dropping them; `appendAuditEvent` omits the column when absent. Portable export and backup/restore preserve both fields, and the Web Audit row displays the recorded path with redaction when present.
5. **Vault use linkage (issue 1021).** Worker Vault secret resolution records `permissionDecisionId` from its allowing `vault.binding-deliver` `PermissionDecision` on the `vault.resolve` Audit event alongside `actor` and `delegatedBy`.
6. **Stored meaning changes for Audit and Turn readers.** Two stored attribution values change with this release without rewriting older rows. First, a governed call made by a Worker now records the Agent (`{ kind: 'agent', id: agentId, responsibleUserId }`) as `actor` with `delegatedBy` naming the Turn's `triggerActor` and chain back to the responsible User; before this change, Worker calls recorded the Turn's `triggerActor` (mostly the User) as `actor`. A Worker that repeats a write under the same `requestId` across the update sends the new `actor` and receives a plain `idempotency_key_conflict` (HTTP 409) on Light App commands and Knowledge maintenance (`knowledge.tell`), never a second effect and never `recovery_required`; for Knowledge maintenance, the look-back matches only the exact same Turn of the same Worker with the same `requestId`, so a direct write of the person or a write of another Worker under that `requestId` is never confused with it. Second, a Goal Task Turn dispatched by the Coordinator now records `{ kind: 'agent', id: 'goal-coordinator', responsibleUserId }` as its `triggerActor` with `delegatedBy` naming the responsible User; before this change, it recorded the responsible User directly as `triggerActor`. In `attention.list`, a Coordinator-dispatched Goal Task therefore reports `viewerStartedRun: null` and `viewerCausedHandoff: null` (matching Automations), while `viewerWaitsOn` remains `true` for the responsible person (and Web toasts use `viewerWaitsOn` for failures and never generate handoff toasts from attention rows).

## Premises

1. Wire schemas are strict and released together with their first-party consumers (`A-EVO-85`), while retained storage and portable readers remain additive for pre-update rows (`A-EVO-18`).
2. Existing rows with `delegated_by_json = NULL` and Turns admitted before the update without `delegatedBy` must remain readable and completable without migration backfill.

## Effects

- `packages/protocol`: adds `DELEGATED_BY_MAX_ENTRIES`, `DelegatedBySchema`, `validateDelegatedByRelationship`, and optional `delegatedBy` on `AuditEvent`, `KernelAuditEvent`, `Turn`, and `ProductTurn`, plus regenerated JSON schemas.
- `packages/config-schema`: adds optional `delegatedBy` on `AgentEnvironmentPackage.scope` (strict live schema and strip-compatible retained validator).
- `apps/nanocore/drizzle/`: adds additive numbered migrations `core/0006_audit_delegated_by.sql`, `user/0002_audit_delegated_by.sql`, `workspace/0004_audit_delegated_by.sql`, and `app/0001_audit_delegated_by.sql` with matching journals.
- `docs/core/retained-format-register.json`: updates the Turn, User Audit, Workspace Audit, Light App, and Native migration journal entries and registers the `auditDelegationChain` family.
- `apps/nanocore`: adds `resolveDelegatedBy` in `src/auth/audit-attribution.ts`, threads `delegatedBy` through admission, Turn creation, Worker packages, Automation occurrences, Goal Coordinator dispatch, Knowledge work, Light Apps, Capability Gateway, Vault use (including `permissionDecisionId` for issue 1021), and Audit storage codecs (`readAuditEventRowV1`, `appendAuditEvent`).
- `apps/web`: projects redacted `delegatedBy` entries in `src/screens/settings/data.ts` and displays the path in `src/screens/settings/AuditRows.tsx`.
- `scripts/operation-stability.json` and `release-notes/v0.2.0-breaking-list.txt`: records the additive `delegatedBy` response schema updates on the seven affected settled operations.

## Reasoning

Computing `delegatedBy` once from verified admission facts keeps attribution uniform across every Audit writer while ensuring it remains strictly evidence and never an authority input. Leaving pre-update records and in-flight Turns untouched preserves historical accuracy and avoids blocking upgrades, while fail-closed reading of `delegated_by_json` ensures damaged audit evidence is never silently dropped.
