---
status: Accepted
id: participant_intent_version
date: "2026-12-30"
level: L2
decider: SUPERVISOR with LINE-M under ENG-FORMAT-GRANT-020-1224
ruling: "Sprint 9 D17, D70, D123 and D135. LINE-M 77d5c108 approved requiring schemaVersion 1 on participant close and disposal intents."
discussion: "Sprint 9 format review, December 29, NanoHost participant close and disposal intent readers"
supersedes: "draining_and_multi_harness_sandbox_contract (only the pre-version sp-j1 and sp-j2 decoding sentence in Choice)"
---

# Require version 1 on participant close and disposal intent rows

## Question

How should NanoCore decode `sp-j1:` close and `sp-j2:` disposal rows in `lifecycle_original_commits.intent_json` that lack `schemaVersion: 1`?

## Options

- Keep decoding unversioned transition rows as unrecorded close deadlines or unversioned disposal rows. That accepts stored rows that cannot prove a member-close deadline, `closeRef` binding, or disposal `proofKind`.
- Rewrite unversioned rows automatically during startup or recovery. An automatic rewrite would invent deadline or proof fields that the original transition never recorded.
- Require closed `schemaVersion: 1` payloads on `sp-j1:` and `sp-j2:` reads and fail closed with `recovery_required` on unversioned, unknown-version, or malformed rows while keeping writers, SQL tables, and Draining missing-deadline fallback unchanged.

## Criteria

Engineering Doctrine D-P4, D-P6, D-P13, and D-P15; `AGENTS.md` DA-1, DA-2, DA-4, P-12, and P-13. Recovery must fail closed when stored authority or proof fields are missing and must isolate a damaged Sandbox without rewriting history.

## Choice

`parseParticipantCloseIntent` and `parseParticipantDisposeIntent` accept only closed `schemaVersion: 1` `intent_json` rows and fail closed with `recovery_required` on unversioned pre-version rows as well as unknown versions and malformed JSON. Current `sp-j1:` and `sp-j2:` writers, NanoHost SQL tables, `closeRef` and `never-sent-pre-t1` proof checks, and the bounded `missingDeadlineDecision` fallback on `sbx-drain:` records remain unchanged. No stored data is rewritten.

## Premises

Every current per-participant close, per-participant disposal, whole-Sandbox stop, and lost-Sandbox close writer already records `schemaVersion: 1` on `sp-j1:` and `sp-j2:` rows. An unversioned transition row carries neither a close deadline nor a bound `closeRef` and `proofKind`, so treating it as valid recovery state cannot establish those facts. Failing closed with `recovery_required` fences the affected Sandbox without blocking healthy Sandboxes.

## Effects

- Only the pre-version `sp-j1:` and `sp-j2:` decoding sentence in Choice of the [earlier Draining and multi-Harness Sandbox decision](20261225-draining_and_multi_harness_sandbox_contract.md) is superseded; that decision remains intact in all other respects.
- `apps/nanocore/src/runtime/execution-turn-storage-ops.ts` removes the unversioned `sp-j1:` and `sp-j2:` schemas and branches, requires `schemaVersion: 1`, and refuses unversioned rows with `recovery_required`; `scripts/structure-refusals/participant-intents.json` refuses the retired schema symbols, and `apps/nanocore/src/storage/shared-sandbox-lifecycle.contract.test.ts` verifies `recovery_required` on unversioned `Closing` and `Disposed` intents.
- `docs/core/retained-format-register.json` and `apps/nanocore/drizzle/extensions/nanohost/README.md` describe closed `schemaVersion: 1` reading and `recovery_required` refusal on unversioned `sp-j1:` and `sp-j2:` rows.

## Reasoning

Requiring `schemaVersion: 1` aligns participant close and disposal decoding with the proof facts that Sandbox recovery and storage release rely on, while updating the retained-format register and journal guide keeps operator documentation accurate without altering historical decision text.
