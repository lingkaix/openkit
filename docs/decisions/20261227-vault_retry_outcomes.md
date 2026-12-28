---
status: Accepted
id: vault_retry_outcomes
date: "2026-12-27"
level: L1
decider: LINE-M within the approved Vault creation format
ruling: "M2-READ 62c30dc9; LINE-M 14e6893c, 5009f80d and a5ed2601, 2026-12-27"
discussion: "Vault creation review, four owner corrections and the complete-loss limit, 2026-12-27"
supersedes: none
---

# Decide the committed outcome before projecting current state

## Question

What decides a Vault creation retry if an item or grant has ended, a status read fails, or the owner's fixed facts disagree with the receipt?

## Options

Reporting a failed status read as a failed write can lead a person to grant consent again. Checking fresh issuance first hides a known ending. Sampling another clock inside a handler can move a result across the expiry boundary. Comparing only two copies of a digest does not detect a changed fixed term.

## Criteria

Engineering Doctrine D-P6 and D-P15, Protocol A-PRT-101 through A-PRT-109, Storage A-STO-42, Evidence A-EVD-8 and Vault A-VLT-30 and A-VLT-34 apply.

## Choice

Use the existing transaction instant for the owner's creation and its prior-effect check. Separate the committed consent from its current projection. Follow the Server grant command's decision order: admit and normalize the request, decide an earlier command under current authority, then apply fresh issuance checks only if nothing was issued. Check immutable terms against the owner's proof without treating a later ending as a contradiction.

## Premises

The storage transaction already has one clock. A share has one fixed expiry. Narrowing ends the original grant and creates a different grant. A receipt can outlive damaged proof, but no request can be reconstructed from a legacy NULL after all links are lost.

## Effects

- `apps/nanocore/src/storage/core-write-operation-table.ts`: `checkPriorEffectOnMiss` receives the existing transaction instant as its fourth argument. The receipt lifetime, classification and synchronous boundary stay unchanged.
- `apps/nanocore/src/vault/vault-storage.ts`: the reference, Workspace grant and share creation operations use the transaction instant. The grant and share reads check fixed terms. Share expiry has the same normalized representation in the request comparison and the owner record.
- `apps/nanocore/src/vault/vault-operation-implementations.ts`, `vault-creation.ts` and `server-mcp-vault-operations.ts`: decide prior creations before fresh issuance checks. A later consent status read does not decide the personal change outcome.
- `apps/nanocore/src/vault/vault-commit-decides.contract.test.ts` and `apps/nanocore/src/storage/vault-create-replay.contract.test.ts`: exercise status read loss, delayed classification, exact expiry, changed inputs, legitimate endings and contradictory fixed terms.

## Reasoning

The original transaction proves whether a change happened. A current read proves only what the caller may see now. Neither a retry nor an unavailable projection grants fresh access.
