---
status: Accepted
id: unknown_replacement_asks_the_worker_to_stop
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222 row 47: no answer of the Host is unknown, and then neither receipt counts; findings A1 and B1 of the independent reviews of cdd3f1858 and d57f094ce"
discussion: "CLEAN-BASE-1222 capability table, row 47"
supersedes: none
---

# After an unknown replacement of a secret, Core asks the Worker to stop

## Question

`worker_gets_a_secret_as_a_file` says that Core stops the Worker when nobody knows whether the Host replaced a secret. What may the Turn, the Audit event and the manual say while the end of the Worker is not confirmed?

## Options

- Say that the Worker was stopped. Rejected. The stop is a request to the Host, and the Host that did not answer the replacement may not answer this either.
- Say that Core asked the Worker to stop, and record the end of the Worker only when the Host confirms it. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchor A-VLT-22.

## Choice

- The sentence "Core stops the Worker" in the earlier record means that Core asks the Host to stop it. The rest of that record holds.
- The Turn says that OpenKit does not know whether the Worker got the new version, and that it asked the Worker to stop. The Audit event says only that nobody knows whether a running Worker got the new version.
- The confirmed end of the Worker is a fact of its own, in the record of its cleanup.

## Premises

1. The request to stop a Worker and the proof that it ended are two answers of the Host.

## Effects

- The message of `credential_replacement_unknown`, the Audit event of `vault.binding-replace` with an unknown end, and the part about secret files in `skills/openkit-ops/references/nanocore-operations.en.md`.
- `apps/nanocore/src/contract/a-worker-gets-a-secret-as-a-file.test.ts` owns the behavior.

## Reasoning

A person who reads that a Worker was stopped does not look for it any more. When the stop is not confirmed, the Worker can still have a part of the new value.
