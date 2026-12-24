---
status: Accepted
id: withdrawal_names_the_turns_that_keep_a_credential
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222 row 47: an ordinary withdrawal is complete when Core refuses the next use, and its answer names the Turns whose Worker still has the value; ENG-CRED-WITHDRAW-1224 keeps A-VLT-13"
discussion: "CLEAN-BASE-1222 capability table, row 47"
supersedes: none
---

# The withdrawal of a credential succeeds and names the Turns that keep it

## Question

A credential program of a Worker can have got a credential before its grant or its secret is withdrawn. The Worker goes on (A-VLT-13), and nobody can call the credential back. What does the withdrawal answer?

## Options

- Succeed and say nothing. Rejected. The person would believe that no Worker has the credential any more.
- Answer 409 `credential_containment_unresolved` while the Worker still has a Sandbox, as `20261224-programs_of_a_worker_ask_for_a_secret` says. Rejected. That code asks the person to try again for the proof of a stop, and here nothing is stopped and nothing is left to do for Core.
- Succeed, and name in the answer the Turns whose Worker keeps the credential. Chosen.
- Stop every Worker that has the value. Not in 0.2.0. The engineer keeps A-VLT-13 (ENG-CRED-WITHDRAW-1224), and such an operation is a separate later unit (`credential-withdraw-modes-1224`).

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-VLT-13, A-VLT-22 and A-EVO-29.

## Choice

The answers of `vault.grant-revoke` and `vault.secret-revoke` carry `keptByTurns`, a list of `threadId` and `turnId`. It is empty when no Worker keeps the credential. A Turn is in the list until the stop of its Sandbox is proved, and not only until the Turn ended: when the Host does not answer, for example, the Turn ends and its Sandbox is still held. Core stops such a Sandbox by itself, so the person has nothing to do but to keep the Host connected. The same request gives the current list. The evidence is the use record of the Vault, which is written before the value leaves Core. So a Worker that can have got the credential is in the list, and one that never asked or only used the SSH agent is not. The Web shows the sentence at the place of the withdrawal.

409 `credential_containment_unresolved` keeps its meaning: a Worker that got the credential at its start or in a file has to be stopped, and the stop is not proved.

## Premises

1. A Worker has nothing of a credential after its Sandbox stopped. The end of its Turn alone does not prove that.
2. The first-party clients change together with this API (DA-1).

## Effects

- `20261224-programs_of_a_worker_ask_for_a_secret`: replaces only the sentences under **Rotation and withdrawal** that say what the withdrawal answers while a Worker still has a Sandbox.
- `vault.grant-revoke` (settled): one new field in the answer, recorded in `release-notes/v0.2.0-breaking-list.txt`.
- `vault.secret-revoke` (release-coupled): the same field.
- `apps/nanocore/src/contract/a-worker-asks-for-a-credential.test.ts` proves the answer.

## Reasoning

A person who withdraws a credential has two questions: does it still work for new uses, and who has it. The status answers the first one, and the list answers the second one with something that the person can act on.
