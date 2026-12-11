---
status: Accepted
id: r0_prior_epoch_qualified_absence
date: "2026-12-11"
level: L2
decider: engineer
ruling: ENG-GOLDEN-FINAL-1211, ENG-R0-DIRECTION-1211
discussion: "Phase R unit R0 card and the golden restart-hold root cause (decision-log rows ENG-GOLDEN-FINAL-1211 and ENG-R0-DIRECTION-1211)"
supersedes: convergence_d3_m5_epoch_diagnostics (second change, only the held older-Epoch exclusion)
---
# A Qualified Successor Proves An Older-Epoch Sandbox Absent

## Question

After a NanoHost restart, a Worker Sandbox created on the older physical Epoch held its admission, its capacity and its retained storage writer for ever. Core asked the successor Host for a Stop of the older-Epoch Sandbox, and the successor answers that Stop with `stop-pending` and `older-epoch-stop-unproved` (the D3-M5 change). No production path produced the `epoch-fenced` proof that Core waited for, so the hold had no exit. The golden restart run failed on this hold. What proves an older-Epoch Sandbox absent and its writer released, without a historical Stop?

## Options

- Keep the held exclusion and add a Create-key correlation for a historical Stop (#1054). Rejected: it adds a durable receipt commitment and a correlation protocol only to repeat a fact that the successor readiness already proves, and the hold keeps no exit until an operator acts.
- Release the restart hold with a temporary bypass (Option A, the parked `conv/golden-a` branch). Rejected by ENG-GOLDEN-FINAL-1211: final solution only.
- Use the parent proof that `docs/core/fault-tolerance.md` already defines: the successor Epoch is ready after its start barrier, and the applied closure of the origin Epoch covers the original Create generation. Prove the writer separately by a new `storage.inspect` on the current Host at each admission. Chosen.

## Criteria

D-P5 and D-P6 (no mechanism without present need; one owner per fact), D-P15 (fail closed with an exit for every hold), ENG-ONCE-RIGHT-1209, ENG-ABCD-1210 (the hold blocked the golden path, class A).

## Choice

Core proves an older-origin resident absent from its qualification: the applied fence of the origin Epoch on the same deployment and target, a covered generation below the observing connection generation, and the resident's Create connection generation at or below the covered generation. Core sends no Stop or Delete for an older Epoch. The Host answers a Delete for another Epoch with `effect_failed` and no effect. Core releases the writer only after a plain `storage.inspect` on the current Host shows the storage available and unattached with the same scope digest, layout digest and volume targets (active and inactive). The request ID includes the admission attempt, so each admission reads again; a failed read changes no state and holds capacity. The Native disposal of the idle roster records the qualification (fence reference, covered and observing generations), checks it against the applied fence and the ready target, and releases the writer and removes the Sandbox slot in the same transaction (S13). The dispatch stop-observation request, `observeFencedSandboxStop`, the transient predecessor inspection carriage and the Host `refuse_prior_epoch_stop` routing are deleted. Prior art: epoch fencing (fencing tokens; the ZooKeeper epoch on leader change) voids all work of an older epoch by one proof of the epoch change, not by one acknowledgement per item; the Kubernetes attach-detach controller reads the current volume attachment state before it attaches a volume to another node.

## Premises

- A new NanoHost process reaches readiness only after its start barrier (`apps/nanohost/src/start_barrier.rs`, `require_prior_mounts_absent` in `apps/nanohost/src/sandbox_stop.rs`) observes every member of the previous slice gone, including the Docker Sandboxes that run under that slice and the OpenShell gateway, and the prior mounts absent. The provider contract `AbsenceProof::EpochRenewalOnly` (`apps/nanohost/src/environment_provider.rs`) states the same rule: release waits for Epoch renewal.
- The Host executes `storage.inspect` fresh for each request and never answers it from history.
- Only an admission that holds the sole claim can attach the retained storage, so no other writer can attach between the read and the disposal commit.

## Effects

- `docs/core/fault-tolerance.md`, Original Cleanup Readback: the S5-EPOCH-G1 paragraph (Host history no longer denies Sandbox absence), the older-Epoch paragraph (qualified successor, no Stop, `effect_failed` for another Epoch's Delete), the writer paragraph (current-Host `storage.inspect`, re-read per admission; #1054 removed) and the prior-Epoch handback sentence.
- `docs/core/lifecycle-contract.json`: S13 `exit.disposition`, S5-M4-FENCE `guard`, S5-EPOCH-G1 `guard`.
- Persisted format: the `sandbox.dispose-idle-members` journal command field `priorEpoch` becomes `{fenceRef, coveredGeneration, observingGeneration}`. Before v0.2.0 final no retained journal holds the old shape in production (the old producer never succeeded).
- `apps/nanocore/src/runtime/turn-executor-factory.ts`, `nanohost-session-dispatch.ts`, `nanohost-cleanup-continuation.ts`, `nanohost-runtime-target-records.ts`, `worker-environment-runtime-effects.ts`; `apps/nanocore/src/storage/core-journal-native.ts`, `harness-lifecycle-codecs.ts`, `nanohost-recovery-native.ts`; `apps/nanocore/src/bootstrap/nanohost-recovery.ts`; `apps/nanohost/src/main.rs`.
- New file `apps/nanocore/src/runtime/nanohost-prior-epoch.ts` holds the qualification read and the current-Host writer check, outside the multi-module bridge file; `docs/core/module-map.json` adds it to the Execution module.
- `apps/nanohost/README.md` and `apps/nanocore/src/runtime/README.md` describe the new behavior.
- Ratchets shrink only: `docs/core/convergence-baseline.json` `module-deps.privateImports` 7112 -> 7110; `scripts/module-boundary-baseline.json` and `scripts/structure-baseline.json` drop the entries of the deleted Stop observation.
- Readers of a retained `epoch-fenced` proof from an earlier release stay (DA-1).
- #1054 closes at landing: its correlation is no longer needed.
- Out of this change: S5-4-RELEASE-PROOF and the other mechanisms without a production submitter (retirement cover, retained original Stop, sealed stopped ingress, retirement inspection admission) go to a separate deletion unit.

## Reasoning

The hold waited for a proof that no production path made, so it had no exit. The successor readiness already proves the older Epoch's Sandbox absent, and the current Host is the only source that can show the writer released now. Using both removes the historical Stop path and gives every hold an exit.
