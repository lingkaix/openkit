---
status: Accepted
id: a_person_takes_a_secret_back_from_one_worker
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "ENG-CRED-WITHDRAW-1224; CLEAN-BASE-1222 row 47: a withdrawal stops a Worker that got the value at its start, and no answer says more than what is proved"
discussion: "CLEAN-BASE-1222 capability table, row 47"
supersedes: none
---

# A person takes a secret back from one Worker, and reads the proof of its delivery

## Question

`vault.binding-revoke` and `vault.binding-deliver` answered 503 for everybody since the start of a Worker delivers its secrets. What do the two operations do now?

## Options

- Remove the secret file from the running Sandbox, and let the Worker go on. Rejected. A program can have read or copied the value, so an answer that it is gone would be false (A-VLT-21).
- Stop the Worker, as after the withdrawal of the grant, and keep the grant. Chosen for revoke.
- Refuse the next request of a credential program for this one Worker only. Rejected. No stored fact ends the use of one Worker by a program, and `vault.grant-revoke` ends it for all of them.
- Let a person deliver a secret into a running Sandbox. Rejected. The start of a Worker delivers every secret that its Agent declares, before the Worker works, and `vault.binding-replace` gives a newer version. A second place that delivers has no need.
- Remove `vault.binding-deliver` from the catalog. Not now. The saved Policy names the delivery to a Worker with this identity.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15. Core anchors A-VLT-9, A-VLT-11, A-VLT-13, A-VLT-18, A-VLT-21 and A-VLT-22.

## Choice

- **Revoke** counts for a secret that the Worker got at its start, as a file or as an environment value. The plan, the receipt and the Thread must belong together. The saved Policy decides, the withdrawal is stored, and then the one mechanism of every withdrawal stops the Worker. The answer is `removed` only when the stop is proved. Without the proof it is `credential_containment_unresolved`, and the same request asks for the proof again. The grant stays, so the next Worker gets the secret. For a credential program or the SSH agent it is refused, and the answer names `vault.grant-revoke`.
- **Deliver** delivers nothing. For a file it returns the stored proof when plan, receipt, version and Thread fit and the receipt counts. Every other request is refused, and the answer says how a Worker gets a secret.
- **What a caller loses.** In 0.2.0-rc.4 Core and the programs of a Worker went through `vault.binding-deliver`. Core now delivers at the start, and the programs ask Worker control. Neither needs the operation.

## Premises

1. A Worker that got a value as a file or in its environment can have copied it.
2. Execution proves the stop of a Sandbox, and only a connected Host can give that proof.

## Effects

- `vault.binding-revoke` and `vault.binding-deliver`: what they do, and their descriptions. Their input and their output stay.
- `apps/nanocore/src/contract/a-person-acts-on-the-secret-of-one-worker.test.ts` owns the behavior.

## Reasoning

A person who sees one Worker go wrong needs to end its use of a secret without a change for the others. The withdrawal of a grant has the mechanism for it, with its order and its proof, so the revocation of one use goes through the same place with one launch in it.
