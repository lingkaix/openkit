---
status: Accepted
id: convergence_b5_vault_policy
date: "2026-12-10"
level: L1
decider: primary (SUPERVISOR) under engineer ruling ENG-DELETE-FIRST-1210
ruling: ENG-DELETE-FIRST-1210, CONV-CONSENSUS-1210 (B-5), SUP-D3R-B5-1210, SUP-D3R-B5-PATHS-1210
discussion: "Convergence Phase D inventory consensus and D3R-VAULT authority and caller review"
supersedes: none
---
# Remove Transported Vault Policy Proof (Convergence Phase D, B-5)

## Question

Which Vault effects can keep a current deciding owner after the portable proof is removed?

## Options

- Carry the original proposal, decision, and Policy documents to the native effect. Rejected: the accepted Phase D route removes this mechanism.
- Treat Main admission or a cached allow as enough for native mutation. Rejected: it drops the effect owner's current authority check and deciding Audit.
- Keep local current checks and deciding Audit when the effect can use them. Refuse effects that cannot reach the current owner at their deciding point. Chosen.

## Criteria

- Engineering Doctrine D-P5, D-P6 and D-P15; AGENTS.md S-1, S-2 and S-5; ENG-DELETE-FIRST-1210.
- The accepted User/Workspace Policy and Audit requirements remain. No retrofit of another cross-store authority path in Phase D.

## Choice

- Worker Login delivery refuses before material resolution. Its Core generation and receipt writes depended on reconstructed Workspace Policy and the original deciding Audit; the other Core binding-owner checks do not supply those facts.
- Worker Login refresh refuses before remote contact. Its native advance and receipt decision has the same Workspace Policy gap; a Main callback cannot authorize a later native savepoint.
- Worker Login replacement refuses before acquisition and affinity mutation. Its native Workspace transaction has no local equivalent of the borrowed Core Policy state and original decision read.
- Core-confirmed automatic quarantine refuses before interception or mutation. The Worker subject does not have ordinary User authority, and the separate User decision cannot substitute for the original Workspace authorization at the Core effect.

Manual Login quarantine keeps its own current User decision and Audit. Existing local Vault checks keep Helper and ordinary binding handling, including the current Core requester check for binding withdrawal and the deciding interception Audit. Completed revocation may look up its original Audit by actor; the actor is not a decision. Human Login bootstrap and ordinary Login observation and removal use their existing rechecks.

## Premises

- The transported Login authority records are transient request values. No retained proposal, Audit, receipt, Login observation, Thread affinity, or Vault reference format changes.
- Current authority accepted in one effect domain cannot authorize a later effect in another. No old command may become an ordinary authority-free command by dropping a removed field.

## Effects

- `apps/nanocore/src/storage/vault-native-codecs.ts`: remove transient Login binding and Core-confirmed quarantine authority fields from private Vault inputs. Preserve the original ordinary and retained codecs. `reference-advance` and `receipt-create` refuse the affected canonical Login family in `vault-native.ts` before mutation. The client validates affected stage records without stripping authority fields.
- Remove `vault-policy-read.ts`, its native decision readback and temporary Policy proof production, and the specialized replacement request entry. Keep ordinary Login completion checks and original Policy/Audit records.
- `docs/core/module-map.json`: retarget the N2 `isCurrentDeploymentAdministrator` citation to its surviving declaration, line 1313 to 1229. `docs/core/convergence-baseline.json`: `module-deps.forbiddenEdges` 1365 to 1351 and `module-deps.nonPublicCrossModuleImports` 2074 to 2050.
- `scripts/structure-baseline.json`: remove seven entries for the deleted Login activation/advance units and the automatic-quarantine authorizer import. No baseline or detector increase.
- Update NanoCore's Vault, runtime, storage and Policy guides for the unavailable paths and kept authorities.

## Reasoning

Apply the D3 deletion pattern: keep the current effect owner, remove transient proof machinery, and refuse before effects when the remaining owner cannot decide. A refusal is not a failed external refresh, does not publish success, and creates nothing to replay.
