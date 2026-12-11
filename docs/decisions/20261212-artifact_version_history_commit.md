---
status: Accepted
id: artifact_version_history_commit
date: "2026-12-12"
level: L1
decider: SUPERVISOR
ruling: SUP-ARTIFACT-UNIT-1212, SUP-ARTIFACT-GO-1212, SUP-ARTIFACT-DIRECT-1212
discussion: "Stage 2 rr-artifact-version-commit design and Astra advice"
supersedes: none
---
# Commit Artifact Versions With Their History

## Question

How can a Workspace accept one version and recover its exact result when History and Files acknowledge separately?

## Options

- Interpret an Item insertion in a SQLite trigger. The trigger misses file references and has no original command input hash.
- Compare in Files after the Item commit. A concurrent loser can leave a completed reference that points to the winner's bytes.
- Commit the version and its producing Item through the existing Workspace History transaction. Publish the privately staged bytes from that commit. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8, D-P13 and D-P15. The frozen Artifact and Item rows identify History as the deciding owner. Local persistence protocol L0 requires durable bytes and exact readback across a lost acknowledgement.

## Choice

History retains the version, predecessor, content digest, original key, input hash and result identity together. The native terminal, Item append and Review transactions apply the same decision to prepared Items. The direct import receipt records v1 without a producing Item. Direct Store import keeps its existing synchronous Files installation. The existing boot admission waits for recovery before validating the file projection.

## Premises

Reviews 18, 21 and 25 established conflicting references under concurrent commands, a representation-dependent trigger and an incorrect cold replay after changed input. Exact command-key staging makes the committed version recoverable without staging a retry body.

## Effects

- `apps/nanocore/drizzle/workspace/0000_baseline.sql` and `apps/nanocore/src/storage/schema/work-product.ts`: retain scoped Artifact version acceptance in `artifact_version_heads` and remove the Item trigger.
- `docs/core/module-map.json`: declare the existing owners' Artifact acceptance, readback, staging and recovery exports used at the transaction boundaries. Shrink the matching module dependency baselines.

## Reasoning

History owns the version decision and Files owns byte publication. The accepted row ties the two effects to one original command. A failed comparison leaves neither a Turn nor an Item. A lost acknowledgment can be settled by reading that original row and verifying the staged or installed bytes.
