---
status: Accepted
id: core_seed_vault_receipts
date: "2026-12-20"
level: L1
decider: engineer
ruling: ENG-CORE-SEED-1219, ENG-SELF-EXPLANATORY-DOCS-1219, ENG-OPUS-TO-CODEX-1220
discussion: "Core scope sprint of 19 December 2026, reviewed placement plan and integration follow-up"
supersedes: none
---

# Preserve Optional Exposure Evidence

## Question

What can a reader conclude from a receipt that lacks exposure metadata?

## Options

- Require every receipt to record its attempt and exposure class. That would exclude valid receipts with no exposure metadata.
- Show the recorded expiry or state that it is absent. Keep exposure metadata optional and forbid any inference of erasure from its absence.

## Criteria

Engineering Doctrine D-P6, D-P7 and D-P12. Each promise has one owner and an independent reader can identify its exact scope.

## Choice

Show the recorded expiry or state that it is absent. Keep exposure metadata optional and forbid any inference of erasure from its absence.

## Premises

A-1. The receipt schema accepts a null expiry and allows the attempt and exposure metadata to be absent. The Vault owns the material independently of a Workspace.

## Effects

- Vault A-VLT-20 preserves a missing expiry and restores the original optional wording. A-VLT-2 and A-VLT-23 state the existing identity and storage requirements with normative keywords.

## Reasoning

An incomplete account of an exposure cannot establish when it ended. The existing Vault receipt schema in `packages/app-api-schemas/src/vault-injection.ts` preserves this distinction.
