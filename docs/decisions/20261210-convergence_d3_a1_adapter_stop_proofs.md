---
status: Accepted
id: convergence_d3_a1_adapter_stop_proofs
date: "2026-12-10"
level: L1
decider: SUPERVISOR with advisor Astra under engineer ruling ENG-DELETE-FIRST-1210
ruling: ENG-DELETE-FIRST-1210 and convergence consensus A-1, with the SUPERVISOR and advisor Astra revision
discussion: "Convergence Phase D inventory, row A-1, and the D3 A-1 cut map section 5"
supersedes: none
---
# Worker Adapter Settlement and Stop Proofs (Convergence Phase D, D3 A-1)

## Question

Which adapter checks can the Worker Shim delete while preserving Turn attribution, native continuation, and retained context?

## Options

- Keep all proof branches. Rejected because Pi compares copies of the same assistant message and Core has no reader for the adapter terminal and retaining-close flags.
- Delete every A-1 branch. Rejected after advisor review. This would lose Codex and OpenCode Turn attribution or retained-context checks, publish Pi before extensions finish, skip Pi's first-success identity check, and accept a Pi retaining close without its acknowledgement.
- Delete the redundant comparisons and outputs identified in the revised cut map. Keep the runtime-specific checks that establish native settlement, retained context, and retaining close. Chosen.

## Criteria

D-P5 and D-P6 limit mechanisms to present needs. D-P15 requires containment when native stop remains unknown. The M5 deletion in commit `9629e3af1` provides the same-change example for preserving the deciding mechanism while deleting the surrounding proof output.

## Choice

The SUPERVISOR and advisor Astra revision narrows C1, C2, O1, O2 and P1 through P4. The process supervisor owns process stop. Codex ignores a repeated identical native terminal while it retains the terminal for the current Turn. Pi takes its assistant outcome from the final `agent_end` at the SDK's `agent_settled` boundary. Pi accepts a single settlement per Turn, reuses the recorded handle at later settlements, and requires the close acknowledgement and confirmed stop for retaining close. A missing acknowledgement triggers a stop attempt and still fails close.

## Premises

- A-1/C1. Codex's pre-stop and post-stop rollout reads bracket the stop. The native history reply omits some rollout bytes, so one persisted read cannot establish that the bytes stayed equal.
- A-1/O1 and O2. OpenCode's message anchor attributes the result. The idle record and `session.get` can disagree, and the last published terminal can change before the next prompt.
- A-1/P1 through P4. Pi can continue the run after `agent_end`. The first successful file identity check establishes the reference, and the close acknowledgement follows native shutdown hooks.
- A-1/W1 and W2. The registered adapters declare best-effort Worker stop. NanoCore consumes neither proof-only output field.

## Effects

- `codex.ts` ignores identical repeats for the remembered terminal and removes terminal and retaining-close telemetry. `codex-runtime-provenance.ts` drops the unused exact native conversation proof. Codex retaining close keeps both reads because byte stability has no second source.
- `outcome.ts` drops the deep match across Pi assistant message copies. `host.ts` retains the SDK settlement boundary and the initial handle promotion. `pi.ts` drops duplicate-triggered stop and repeated checks of an already recorded handle at settlement. It requires an acknowledged close and a confirmed stop, with the existing pipe and channel-evidence checks.
- OpenCode keeps its attribution, idle consistency, published-boundary and retaining-close checks. Its terminal and retaining-close booleans leave the adapter evidence output. Capture continues to use its native terminal observation.
- `harness-control.ts` removes the exact stop variant and the absence proof member from the first-party inventory wire. The convergence inventory citations follow the schema declarations. The Worker Shim TypeScript counterparts remain pending the independent test author's compiled fake update.
- `WorkerNativeEvidence` reports process and pipe observations. DeepSeek stays outside this unit.

## Reasoning

A terminal reports the current Turn's outcome. A retaining close also needs the runtime's own evidence that it preserved the context a successor will use. Confirmed process stop answers whether any process remains. The revised cut removes duplicate observations while preserving each check that answers a separate question.
