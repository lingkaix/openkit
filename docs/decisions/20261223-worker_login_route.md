---
status: Accepted
id: worker_login_route
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab with SUPERVISOR, 2026-12-23: a Worker whose Harness needs a login gets it through Core as A-VLT-11 and A-SBX-19 say"
discussion: "Unit T1-RECOVERY-1222 of CLEAN-BASE-1222, row RG-P4-B8"
supersedes: none
---

# Give a running Worker its login through one Core route

## Question

The Harness of a Worker asks `POST /worker-control/harness/login` for the login that its package declares. Since [Remove Transported Vault Policy Proof](20261210-convergence_b5_vault_policy.md) every such request was refused, because the deciding write rebuilt the Policy of the Workspace from a carried proof. Who decides now, and what does the Worker get?

## Options

- Keep the refusal. Rejected. The reason for it is gone: the live Worker routes check the open attempt, the person and the Policy of the Workspace again for each request, and the Vault checks the grant and the login off the main thread.
- Bring back the earlier exchange with its leases, native bindings and replacement chain. Rejected. It reads the state of a run a second time, from records that nothing writes any more.
- Put the login into the package or a file of the Sandbox at the start. Rejected by A-SBX-19.
- One route that joins the checks that already exist, a plan at the start of the Worker and a receipt after the report of the Harness. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. Core anchors A-VLT-9 to A-VLT-15, A-VLT-19 and A-SBX-19. Repository rules S-1, S-2 and Q-2.

## Choice

- This record replaces the first item of the choice in `convergence_b5_vault_policy` (delivery refuses). Its other items stay: renewal, replacement and automatic quarantine refuse.
- The start of a Worker creates the injection plan, which names the version of the login. The route gives out only that version.
- A request counts only when its token, its package, the current run and the Sandbox that the Host names agree. The checks run again after the login was opened.
- The Worker gets the access token, the account and the identity of the delivery. The refresh token stays in Core.
- The receipt exists only after the Harness reported the arrival. If the record of it is unknown, the answer says so, and the same request settles it.
- Every refusal is the same answer. The cause goes only to the redacted log of the operator.

The nearest example in the repository is `runtime/team-tool-credentials.ts` (plan, audited opening, second check, receipt). Its order is adopted. Its plan for each call is not: a login lasts for a run.

## Premises

1. The Host strips the Sandbox header from the request of a Worker and writes its own.
2. One process of Core holds the current run of a Turn, so a second reader of the run state is not needed.

## Effects

- `apps/nanocore/src/runtime/worker-login.ts`: the new route and the plan at the start.
- `docs/decisions/20261210-convergence_b5_vault_policy.md`: its delivery item no longer applies. The record itself is unchanged.
- The guides of NanoCore, its runtime, its Vault and its storage.
- No retained format, no lifecycle and no registered feature changes. `worker.harness-login.v1` still enables nothing by itself (A-EVO-75).

## Reasoning

The delivery of a login is one more use of a credential by a running Worker. It needs the same facts as a tool call with a credential, and those facts have one live owner each. What Core cannot decide safely yet, such as a renewal, stays refused instead of half built.
