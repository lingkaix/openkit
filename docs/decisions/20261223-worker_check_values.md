---
status: Accepted
id: worker_check_values
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, order of 12-23 on gap row 22 (credential checks in every collection)"
discussion: "capability-gaps-1223, row 22; review2-bk-opus-249f6b0ec, findings B1 and B2"
supersedes: none
---

# Core tells the Host for each collection which credentials the Worker got, and can do so after a restart

## Question

The Host sends the files of a Worker only after it looked in them for every credential that the Worker got. It refuses a request that does not name them, and Core named none. Where does Core have these values, and what happens when it has them no more?

## Options

- Store the values with the attempt. Rejected. A credential would then be outside of the Vault.
- Keep them only in memory. Rejected. After a restart nobody could check the files, and each such Sandbox would stay held.
- Collect without the check after a restart. Rejected. A credential could then get into the Workspace.
- Store what is needed to have the same values again, and no value. Chosen.

## Criteria

Engineering Doctrine D-P8, D-P13 and D-P15. Core anchors A-VLT-3 and A-VLT-15.

## Choice

The attempt keeps the SHA-256 digests of the two credentials that Core makes for a Worker. Core writes them before the Worker gets the credentials. The Host compares digests, so it never needs these two values. For the secrets of the team, the Vault already keeps the exact version that each Worker got, and Core takes that version out of the Vault again through the path that records each use. It does so only while the grant still allows it, because A-VLT-3 asks for a current grant at every use.

Core does not take files that contain a credential, and it does not ask for files that it cannot check because a secret was revoked or its grant ended. The Turn fails with that reason, and the Sandbox stays held, as the runtime model says for a collection that failed.

The answer of the Host is final for its request. When it is no answer about the files, for example because the connection broke, Core makes a new request for the same collection under a new transfer ID. The time between two requests doubles, up to a little more than an hour.

Each release reads the record of the files of every Worker once more after the end of the Sandbox is proved, because the wait for that proof can be long.

## Premises

1. The two credentials are random and long, so their digests do not reveal them.
2. To read the files of a Worker that is done changes nothing, so Core can ask for them again.

## Effects

- `docs/core/retained-format-register.json`: the family "Digests of the credentials with which a Worker reaches Core" is new, and the Core journal ends with `0005_attempt_loopback_digests`.
- `apps/nanocore/src/runtime/worker-files-credentials.contract.test.ts`: owns which credentials the Host looks for, and what happens to files that contain one or that cannot be checked.
- `apps/nanocore/src/runtime/worker-files-release.contract.test.ts`: the claim on a Sandbox also stays when the record of its files gets lost while Core waits for the end of the Sandbox.

## Reasoning

A digest is enough for the check and useless for access, so it can be stored. The Vault stays the only place that has the secrets of the team. A Worker with a credential in its files keeps its place on the Host until somebody decides otherwise; a change of that rule belongs to the runtime model.
