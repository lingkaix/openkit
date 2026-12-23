---
status: Accepted
id: worker_environment_receipt_facts
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222, with an independent review
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; review2-n2-923cf46ee A1 and A4, review2-primary-5f6fc9a4f B1 to B4"
discussion: "CLEAN-BASE-1222, receipts of worker-environment.prepare and worker-environment.purge"
supersedes: none
---

# Two receipts keep a fact of the first attempt

## Question

A receipt holds only the identity of its request. Which commands need more, and what proves the answer of an old deletion request?

## Options

- Read the answer from the current state. A later deletion then changes the answer of an earlier request. Rejected.
- Keep the whole answer in every receipt. Readers would trust stored answers instead of the records of the owner. Rejected.
- Let two named commands keep a closed set of facts. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P13. The deciding properties are an unchanged earlier answer and a refusal when evidence is lost.

## Choice

A direct preparation keeps the reference of the credential that started it, as 20261212-prepare_accepted_observed decided and A-PRT-116 requires. A deletion keeps its result and the state in which it left the environment. Its audit event keeps the same facts, commits with the receipt and outlives it.

## Premises

- A-1. A later settlement changes the environment, so its current state cannot answer an earlier request (A-PRT-105).
- A-2. Both records commit in one transaction. A single one before the receipt can end is lost evidence, not an ordinary end (A-PRT-106).

## Effects

- The [retained format register](../core/retained-format-register.json) names the reader in the family Direct Worker environment preparation acceptance, and adds the family Worker environment deletion receipts.

## Reasoning

Both shapes existed before the clean base. This record names their reader and the rule for lost evidence, so that no other command starts to keep answers in a receipt.
