---
status: Accepted
id: worker_contract_mismatch_retirement
date: "2026-12-22"
level: L2
decider: engineer
ruling: "Engineer approval 2026-12-22 02:19Z (CR-WENV-MISMATCH-1222)"
discussion: "Engineer and clean-room mismatch derivation, 2026-12-22, replacing Worker contract refusal recycle, budget and maintenance hold with visible Turn termination and ordinary Sandbox stop"
supersedes: "retry, hold and continuation parts of docs/decisions/20261221-worker_environment_contract_v2.md and premise A-8 of docs/decisions/20261219-core_seed_sandbox.md"
---

# Fail Refused Worker Admissions Visibly And Retire Incompatible Incarnations Through Ordinary Stop

## Question

When a Worker image or live Worker Shim fails the published `openkit-worker-v2` contract check, should Core maintain a per-Turn automatic recycle budget, continuation handoff, and mismatch-only maintenance hold with a separate repair command, or should Core end the affected Turn visibly and retire an incompatible live incarnation through the ordinary Sandbox stop owner?

## Options

1. Keep the per-Turn automatic recycle budget, refusal-sponsored continuation handoff, mismatch-only maintenance hold (`sandbox.release-refusal-hold`), and human hold-repair command (`administration.sandbox-hold-repair`). Rejected because retrying a bad image proves nothing, cross-store refusal ledgers and repair state machines couple Turn outcomes to physical cleanup and leave idle or post-submission refusals without a clean exit, and correcting an image should not require repairing earlier Turns.
2. Restore an incompatible live incarnation in place on a later valid poll without retiring it. Rejected because a confirmed bad live report on a bound Shim can reopen an unsafe route or leave a permanently broken idle resident occupying the only Host slot; only loss of contact before a stop decision can recover by revalidation.
3. End a definitively refused Turn visibly with no automatic retry or continuation, create no maintenance hold from refusal alone, close admission to and retire any confirmed incompatible live Sandbox incarnation through the ordinary Sandbox stop owner even when idle, and keep existing holds strictly for real unproved effects or possible writers. Chosen.

## Criteria

Product Vision §9.1 requires independent Worker environments and reduced operational overhead with visible, actionable outcomes. Engineering Doctrine D-P4 separates retained data continuity from disposable first-party mechanisms, D-P5 and D-P6 require one minimal owner per decision without parallel ledgers, D-P8 keeps runtime modules deep and decoupled, and D-P15–D-P16 preserve fail-closed safety and honest reporting of unknown outcomes.

## Choice

Core handles a Worker contract mismatch with three independent owners: admission decides whether delivery can proceed, the Turn owner decides what happened to the request, and the Sandbox owner decides whether a physical incarnation can ever run again. There is no per-Turn rescue counter, no refusal-sponsored replacement or continuation, no mismatch-only maintenance hold, and no second human repair path.

When a definitive Worker contract refusal wins before work submission, Core fails the affected Turn (`worker_release_incompatible`) through T2 or T10 with an actionable reason and corrective guidance. When a confirmed live contract refusal occurs after possible work submission, Core preserves each submitted Turn's own committed outcome or interrupts it through T11 or T12–T13 with unconfirmed effects marked unknown. For any confirmed incompatible live Sandbox incarnation, including an idle incarnation with no waiting Turn, Core closes admission and retires that incarnation through the ordinary Sandbox stop and release rules (S2, S6, or S7 through S12/S13 and V2/V3). Refusal alone creates no maintenance hold; real unproved effects and physical claims retain their existing A-FLT-50 holds until the owning release proofs complete. Subsequent authorized work uses a newly admitted incarnation on the current authorized image once applicable release proofs finish, without any repair command. Core retains automatic application of an eligible successor image under an owner maintenance grant.

This decision supersedes only the retry, hold, and continuation portions of `docs/decisions/20261221-worker_environment_contract_v2.md` (the release-refusal recycle budget, `sandbox.release-refusal` / `sandbox.release-refusal-hold`, and `administration.sandbox-hold-read` wording) and premise A-8 of `docs/decisions/20261219-core_seed_sandbox.md`. It explicitly replaces the Sandbox retry and hold clauses of `legacy:docs/specs/20260910-app_update_delivery.md` (lines 116 and 128). Exact Core-to-Host release matching, Host replacement (`A-SBX-49`), the bound-poll HTTP 409 acknowledgement order (`legacy:docs/specs/20261116-nanohost_transport.md` line 121), delegated maintenance grants, and all storage, fencing, and release-proof promises remain intact.

## Premises

A-1. A Worker contract refusal is a deterministic predicate failure against the current image or live peer; retrying the same bad image proves nothing, and fresh admission on demand can validate a corrected or owner-granted successor without consulting refusal history.

A-2. Separating admission, Turn outcome, and physical incarnation retirement removes cross-store continuation state while keeping every physical exclusion, release proof, and unproved-effect hold intact under A-FLT-50 and the lifecycle contract.

A-3. A confirmed incompatible live Sandbox incarnation must still be retired through the ordinary outside stop owner even when idle so a broken resident cannot reopen or strand single-slot capacity.

## Effects

- `docs/core/sandbox.md` amends `A-SBX-48` to require closing admission and retiring an incompatible Sandbox incarnation under the ordinary Sandbox stop and release rules, prohibit creating a replacement solely because of a refusal, and permit subsequent authorized work on a newly admitted incarnation after applicable release proofs.
- `docs/core/fault-tolerance.md` amends the Sandbox refusal sentences of `A-FLT-52` to require a visible failure or preserved interruption outcome with no refusal-triggered retry, resumption, or mismatch-only maintenance hold, while keeping existing A-FLT-50 holds for unproved effects and physical claims and keeping Host replacement unchanged.
- `docs/core/contract-evolution.md` updates the version-refusal routing summary and opening cross-reference so Sandbox owns retirement of a refused Sandbox incarnation and replacement of a refused Host, and Fault Tolerance owns the affected work and the exit of every hold.
- `docs/core/lifecycle-contract.json` adds definitive Worker contract refusal before work submission (`failure_kind = worker_release_incompatible`) to T2 and T10 triggers, adds loss of the serving Worker through confirmed live contract refusal after possible submission to T11, T12, and T13 interruption triggers and projections, and clarifies in `participant_contract.admission.bind` that fresh placement after failed idle adoption cannot retry a Turn whose own Worker admission was refused.
- Production implementation removes the mismatch-only refusal order, per-Turn recycle budget, refusal continuation handoff, `image.admission-rejected` hold conversion, and `administration.sandbox-hold-read` / `administration.sandbox-hold-repair` workflow, routing confirmed incompatible live incarnations to the ordinary Sandbox stop owner even when idle.

## Reasoning

Using Kubernetes-style reconciliation of desired versus observed state and gRPC-style separation between provably unsubmitted and possibly submitted work eliminates the seven-round defect cluster in refusal budgets, predecessor chains, and hold repair. Ordinary admission, Turn terminalization, and Sandbox stop/release owners already carry every safety barrier needed to prevent early delivery, preserve submitted outcomes, retain unproved-effect holds, and reclaim capacity once physical absence and Workspace cleanup are proved.
