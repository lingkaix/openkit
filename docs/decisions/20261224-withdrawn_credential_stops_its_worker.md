---
status: Accepted
id: withdrawn_credential_stops_its_worker
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "state-t1-1222, row 23: one stop for every kind of credential, and the withdrawal answers with what is proved"
discussion: "CLEAN-BASE-1222 plan row 23; the bounded collection before the stop is in the same state file"
supersedes: none
---

# A withdrawn credential stops the Worker that has it

## Question

An administrator or an owner withdraws a credential while a Worker has its value. The Vault gives the value to nobody any more, but nobody can take it back from the Worker. What happens to that Worker, and what does the answer to the withdrawal say?

## Options

- Only block new uses, and mark the session as out of date. Rejected. The Worker keeps a value that a person withdrew, possibly because it leaked.
- Refuse the withdrawal until the Workers ended. Rejected. The block of new uses must not wait for anything.
- Answer at once and stop the Worker later. Rejected. The person would read a success while the Worker still has the value.
- Stop the Workers, wait a bounded time for the proof, and say so when there is no proof. Chosen.
- Stop a Worker also when a grant or a secret only expires. Rejected. A-VLT-14 enforces an expiry when a boundary evaluates it, and asks for no background transition.

## Criteria

Product Vision, and Engineering Doctrine D-P13 and D-P15. Core anchors A-VLT-13, A-VLT-14, A-VLT-21, A-VLT-22 and A-SBX-46.

## Choice

- **What withdraws.** The revocation of a secret, the revocation or narrowing of a grant, the withdrawal of a shared login by its owner, and the quarantine of a login. Each one first ends new uses.
- **Who is stopped.** Every Worker for which the Vault recorded a use or a receipt of the credential through one of the withdrawn grants, also when nobody confirmed that the value arrived. A credential that stays in Core, such as the one of a tool server, stops no Worker.
- **How.** A Turn that did not start yet does not start. A running Turn is interrupted. Both end as `interrupted` with the code `credential_withdrawn`. When Core cannot confirm the end of the Worker, the Turn keeps its unknown outcome, and its message also names the withdrawal.
- **The files.** Core asks the Host for them one time, inside the usual bound, and then stops the Sandbox. They stay in the directory of the Thread when Core did not get them.
- **The answer.** Success means that the Sandbox of each of these Workers is proved to have ended. Core waits up to 60 seconds for that, and not at all while no Host is connected. Without the proof the answer is 409 `credential_containment_unresolved`; the credential is withdrawn, and the stop goes on.
- **Asking again.** The same request asks for the proof again, so a secret that is revoked already can be revoked again. A narrowed grant cannot be narrowed again; its answer names the earlier grant, whose revocation asks for the proof.

## Premises

1. A Sandbox with a stored credential serves one Turn (A-VLT-21), so its stop ends no other work.
2. The Vault records a use before the value leaves Core, so no Worker can have a value without a record.

## Effects

- `vault.secret-revoke`, `vault.grant-revoke`, `vault.grant-narrow`, `vault.grant-withdraw` and `vault.login-quarantine`: error code `credential_containment_unresolved`; `vault.secret-revoke` accepts a reference that is revoked already.
- `vault.grant-narrow`: the Audit event in a Workspace no longer names the kind of the Vault backend, for which only the server database has a place; before, that event made every narrowing of a Workspace grant fail.
- The end of a Turn: error code `credential_withdrawn`.
- `apps/nanocore/src/runtime/withdrawn-credentials.contract.test.ts` owns the behavior for stored secrets, `worker-login.test.ts` the choice of the Worker for a login, and `team-tools.contract.test.ts` the credential of a tool server.

## Reasoning

The block and the proof are two facts with two times. The block is a local write and is immediate. The proof comes from the Host, so it can be late or missing, and Core reports that as unknown instead of as a success. The answer waits because the person who withdraws a leaked credential needs exactly this fact.
