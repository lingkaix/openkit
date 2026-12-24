---
status: Accepted
id: programs_of_a_worker_ask_for_a_secret
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "CLEAN-BASE-1222 row 47, plan agreed 01:02Z: the credential programs and the SSH agent come back through the owner of the secrets of a Worker, without a change of the Host"
discussion: "CLEAN-BASE-1222 capability table, row 47"
supersedes: none
---

# The programs of a Worker ask Core for a stored secret when they need it

## Question

An Agent can declare a stored secret for a credential program (Git, Docker, AWS, Kubernetes, Google) or for the SSH agent. The Worker software has these programs, and Core refused every Worker of such an Agent since `20261210-convergence_b5_vault_policy`. How does a program get the credential, and what happens to it after a rotation or a withdrawal?

## Options

- Open the secret when the Worker starts, and keep it for the programs. Rejected. The value would be in the Sandbox without a need, and a rotation would not reach the program.
- Open the secret for each request, decided anew. Chosen.
- Keep the version of the start for the whole Turn. Rejected. Nothing of the credential is in the Sandbox before a request, so nothing speaks for an old version.
- Stop the Worker when the grant ends, as for an environment value or a file. Rejected. A-VLT-13 ends this authority at the fence of the grant, without stopping the Sandbox. The engineer confirmed the anchor (ENG-CRED-WITHDRAW-1224): an operation that stops every Worker with the value is a separate unit after 0.2.0.
- Require that the Host names the Sandbox of each request, as for a login. Not now. The Host names it only on the requests of the Harness and of a login, and this change makes no change of the Host.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P13 and D-P15. Core anchors A-VLT-3, A-VLT-9 to A-VLT-15 and A-VLT-17 to A-VLT-20 and A-VLT-22.

## Choice

- **Start.** The start of the Worker writes the plan of the use, and opens nothing.
- **Request.** `POST /worker-control/credential-helper` counts only with the control token of the Worker, the exact place of its Turn, the run that this process works on, and time left. The target in the request must be the one that the Agent declares. Then Core checks the grant, the secret and the rights of the person, asks the saved Policy, opens the current version, checks the run and the grant again, writes the receipt and answers.
- **Refusal.** Every refusal has one answer, so a program learns nothing about the reason. The log of the operator has the reason.
- **SSH.** The key stays in Core. The agent gets the public key or one signature, and its receipt has the exposure `mediated-handle`.
- **Rotation and withdrawal.** The next request gets the rotated version. After the end of the grant the next request is refused, and the Worker goes on. Core cannot call back what a program already got. So the withdrawal of the grant or the secret answers `credential_containment_unresolved` while a Worker that got the credential still has a Sandbox. The answer names the Turn, and a person can stop it. The use record of the Vault is the evidence, and it is written before the value leaves Core. A Worker that never asked, or that only used the SSH agent, does not keep the withdrawal from succeeding.
- **The files of the Worker.** The Host looks for every value that a program got, also for user names and access key names, because some systems put a token there. After a restart Core reads them again from the versions in the records of the uses.
- **Saved Policy.** A gate for `vault.binding-deliver` decides about each opening of a secret for a Worker: at its start for an environment value or a file, and at each request of a program.

## Premises

1. The control token belongs to one package, and Core knows the run and the Turn of that package.
2. The Vault records a use before the value leaves Core.
3. The Host prepares nothing for these programs. The Worker software makes them from the package.

## Effects

- `20261210-convergence_b5_vault_policy`: the refusal of a Worker that needs a credential program or the SSH agent is replaced. A provider of the Sandbox stays refused.
- `vault_injection_plans`: a plan with `backend_capability_requirement` `worker-control` permits receipts for a later version of its secret. No stored shape changes.
- `apps/nanocore/src/contract/a-worker-asks-for-a-credential.test.ts` owns the behavior.

## Reasoning

The programs, their declarations and their wire were there. What was missing is the one place in Core that decides at the moment of the request. The run that is in memory is that place, as for a replaced file: it knows the plan, the person and what the Host has to look for. The saved Policy has one owner for every effect on the Vault of a Workspace, and a Worker now goes through the same one as a person.
