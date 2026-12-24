---
status: Accepted
id: withdrawal_reaches_every_worker
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "state-t1-1222, row 23: the withdrawal answers with what is proved; repair of the independent review of a77344ae6"
discussion: "CLEAN-BASE-1222 plan row 23, findings A1, A2 and A3 of the review"
supersedes: none
---

# A withdrawal reaches every Worker, also when a record fails

## Question

`withdrawn_credential_stops_its_worker` decides that the withdrawal of a credential stops the Workers that have it and answers with what is proved. The withdrawal writes to several databases. What happens to the Workers when one of these writes or reads fails, and what may the Turn say before the proof?

## Options

- Stop at the first failure and let the person repeat the request. Rejected. The credential is withdrawn by then, a Worker keeps it, and nobody asked it to stop. A narrowing cannot even be repeated.
- Write the withdrawal, its later steps and its Audit event in one transaction. Rejected. A Workspace, a person and the server each have their own database.
- Leave a Workspace out when it cannot be read. Rejected. A Worker that runs there would be hidden behind a success.
- Count every Workspace that cannot be read as unproved. Rejected. One damaged Workspace anywhere would keep every login of every person from ever being proved.
- After the withdrawal is stored, try every other step independently, and answer with what is missing. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-VLT-13, A-VLT-22 and A-SBX-46.

## Choice

- **Every step is tried.** After the withdrawal is stored, the stop of the Workers, the later steps in other databases and the Audit event do not wait for each other's success.
- **An unknown write counts as a withdrawal for the Workers.** When Core does not know whether the withdrawal is stored, it asks the Workers to stop all the same, and the answer says that it is unknown.
- **The answer.** A missing proof comes first: 409 `credential_containment_unresolved`. When the proof is there and only a step or a record is missing, the answer is 409 `recovery_required`. It says that no Worker has the credential any more and which request completes the withdrawal. When an administrator withdraws a credential, the Audit event of a stored withdrawal says `failed` only when the encrypted value could not be revoked with it.
- **Records that cannot be read.** The Workers that Core does know are stopped. The answer is unproved while a Sandbox is open in a Workspace whose records cannot be read. When no Sandbox is open there, no Worker can have the credential, so nothing is hidden.
- **The Turn.** It says that OpenKit asked the Worker to stop. It never says that the Worker is stopped, because it can end before its Host proves that. The answer to the withdrawal carries the proof.

## Premises

1. A Worker has a credential only while its Sandbox exists (A-VLT-21).
2. The record of a use names the credential, the grant and the launch, so a list of the grants is not needed to find the Worker.

## Effects

- `vault.secret-revoke`, `vault.grant-revoke`, `vault.grant-narrow`, `vault.grant-withdraw` and `vault.login-quarantine`: error code `recovery_required` when the withdrawal is stored and a later step or its Audit event is missing, or when it is unknown whether it is stored.
- `vault.grant-withdraw`, `vault.grant-issue` and the login operations: when only the Audit event is missing, the message of `vault_withdrawal_incomplete` and `vault_login_incomplete` says so.
- The message of a Turn that ends with `credential_withdrawn`, or with an unknown outcome after a withdrawal.
- `apps/nanocore/src/runtime/withdrawn-credentials.contract.test.ts`, `apps/nanocore/src/runtime/a-withdrawn-credential-does-not-say-the-worker-is-stopped.contract.test.ts` and `worker-login.test.ts` own the behavior.

## Reasoning

A withdrawal is one intention of a person with several effects in separate places. Only the first one can refuse it. When a later one fails, the worst result is a Worker that keeps a leaked credential while the person believes that the request did nothing, or everything. So the stop depends on nothing but the stored withdrawal, and the answer names the one fact that the person has to act on.
