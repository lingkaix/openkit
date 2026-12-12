---
status: Accepted
id: workspace_scheduling
date: "2026-12-12"
level: L2
decider: SUPERVISOR
ruling: "SUP-SCHED-START-1212, ENG-E5-E7-1212, SUP-SCHED-REPAIR-1212"
discussion: "Format architecture sections 4.5 and 5.1, R.2 and R.6, engineer answers E5 and E7"
supersedes: none
---
# Workspace Scheduling

## Question

Which owner decides a schedule fire, and how can it recover after a crash during admission?

## Options

- Keep definitions and history in the deployment queue database.
- Commit the fire in the Workspace and send its original request through ordinary Core admission.

## Criteria

A Workspace must carry its history across restore and MOVE. One issued request must produce at most one admission. A pause must prevent new fires while preserving issued requests.

## Choice

The Workspace commits the occurrence, target generation, revision, input, cursor and Audit together. E7 keeps one history row for a skipped range. E5 limits each CHECK to states named by the lifecycle contract or a Core anchor. The Core writer owns queue admission and attempts. The occurrence records acceptance against its queue key or a proved refusal with its reason.

## Premises

The requested Thread, actor, Turn and input digest belong to the issued request. W1 clears enable authority and pauses active definitions before it publishes a restored generation. A live poll must still prove its own authority when it requests a child Turn.

## Effects

- The Control Kernel row and Workspace ownership clause in `docs/core/storage.md` place definitions, enable authority, cursors, inputs, events and schedule history in the Workspace.
- Active Work Semantics in `docs/core/work-model.md` defines the separate fire and admission decisions. Recovery looks up the original queue key first. An accepted entry can publish only its original Turn. An absent entry goes through ordinary admission with current authority, even after a definition change. Uncertain results remain pending.
- The family “Scheduler queue and attempts, Workspace schedule definitions and occurrence history” in `docs/core/retained-format-register.json` records these readers and keys. An event uses the occurrence as its deduplication record.
- In `docs/core/module-map.json`, Execution keeps the automation-scanner writer and targets the Workspace file. P56 exposes the scheduled principal. P57 checks Workspace access and poll disclosure authority. P58 reads the original published Turn.

## Reasoning

The original queue key distinguishes a lost acknowledgement from work that never reached Core. The Workspace can recover without a second queue or a transaction spanning databases. A derived in-memory owner hint only routes lookups. Each selected Workspace supplies its own current lineage.
