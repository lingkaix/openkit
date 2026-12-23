---
status: Accepted
id: withdrawal_answer_names_its_grant
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "state-t1-1222, row 23: the withdrawal answers with what is proved; repair of the independent review of a97979f69"
discussion: "CLEAN-BASE-1222 plan row 23, findings A1 and A2 of the second review"
supersedes: none
---

# The answer to a withdrawal names the grant that ended

## Question

`withdrawal_reaches_every_worker` lets the answer to a withdrawal say that no Worker has the credential any more. A credential can have several grants, and a narrowed grant has a successor. What may the answer say when only one grant ends? And what happens to a Worker when the plan of its recorded use cannot be read?

## Options

- Say the same for a grant as for the whole credential. Rejected. Another Worker can have the credential through another grant, and it keeps running.
- Look for the other grants and report them too. Rejected. The person asked to end one grant, and the list of the grants shows the others.
- Say only what the withdrawn grant or credential ended. Chosen.
- For an unreadable plan, leave the Worker running and only report the missing proof. Rejected. The recorded use already names the Worker.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-VLT-13 and A-VLT-22.

## Choice

- **A grant.** Every message about a withdrawn grant names it, and speaks only of the credential that Workers get through it. This holds for the revocation, the narrowing and the withdrawal by the owner of a login.
- **A secret or a login.** The messages about its revocation or quarantine speak of the credential itself.
- **An unreadable plan.** The Worker that the recorded use names is stopped, and the proof counts as missing. Only a plan that was read shows that the credential stayed out of the Worker.

## Premises

1. The record of a use names the launch and the grant. The plan only adds how the credential was handed over.

## Effects

- The messages of `credential_containment_unresolved` and `recovery_required` for `vault.secret-revoke`, `vault.grant-revoke`, `vault.grant-narrow`, `vault.grant-withdraw` and `vault.login-quarantine`.
- `apps/nanocore/src/storage/withdrawal-with-a-failing-database.contract.test.ts` and `apps/nanocore/src/runtime/worker-login.test.ts` own the behavior.

## Reasoning

A person who withdraws one grant after a leak acts on the sentence of the answer. A sentence about the whole credential would tell them that the leak is closed while another grant is still open.
