---
status: Accepted
id: turn_and_sandbox_end_separately
date: "2026-12-23"
level: L2
decider: Engineer
ruling: "ENG-SANDBOX-TURN-LEVEL-1223, 12-23 07:28Z; text and details by CLEAN-BASE-1222 primary 6fea68ab"
discussion: "review2-bk-opus-dc729b29a; capability-gaps-1223, row 22"
supersedes: s5_original_turn_closeout (only the sentence of S5-7 "A retained failed, cancelled or unknown collection is not missing and must not be replaced by a loss step."); unavailable_worker_files (only that a collection that began holds the Sandbox until Core has the files, and that the record needs an interrupted Turn and no accepted final status); worker_check_values (only that the Sandbox stays held after a refused collection, and the longest time between two requests)
---

# A Turn and its Sandbox end separately

## Question

A Turn failed, and the files of its Worker could not be collected: they contain a credential, Core can no longer check them, or the Host does not send them. The Sandbox then stayed held, and with it a place on the Host and the directory of the Thread. Does the failure of a Turn decide about the Sandbox, and what ends the hold?

## Options

- Keep the Sandbox until its files are collected. Rejected by the ruling. A failure of one Turn then takes a place of the Host from everybody, and for a refused collection nothing ever ends it.
- Keep the Sandbox until a person decides. Rejected. The files are in the storage of the Thread, so the Sandbox holds nothing that the person needs for the decision.
- Give the Sandbox back without a record. Rejected. Nobody could tell later that files were not collected.
- Remove the refused files, so that the next Worker starts clean. Rejected. That is a loss of data that nobody asked for.
- Write one record of the files for each Worker, collected or not collected with a cause, and give the Sandbox back for its own reasons. Chosen.

## Criteria

Engineering Doctrine D-P8, D-P13 and D-P15. Core anchors A-FLT-50, A-STO-44, A-VLT-3 and A-VLT-15.

## Choice

The section [Turn Closeout And Sandbox Release](../core/runtime-model.md#turn-closeout-and-sandbox-release) has the rules. This is how Core applies them.

- **Refused for good.** A credential in the files, a credential that Core cannot read any more, and a Host that says that it cannot read the files give the record at once.
- **Any other failure.** Core repeats the collection for five minutes from its first try while Core runs, and then writes the record.
- **No answer.** While a request has no answer, the Host may still read the directory. The Sandbox and the directory stay held until the Host answers, proves the end of that Sandbox, or has another physical Epoch. The Host proves its Epoch; a time limit is no proof.
- **No start.** A Turn whose Worker never got its start has no files, and its Sandbox is given back without a record.
- **A Host process that started again.** Its earlier Sandboxes ended with the earlier process. The Turn ends as interrupted with an unknown outcome when its Worker had started, and as failed when it had not.
- **Secrets of earlier Workers.** A collection also looks for the secrets of each earlier Worker whose files in that directory were not collected since the last accepted files. Core takes them out of the Vault under the original grant, or under any active grant for the same secret. When Core cannot read one of them, it starts no Worker in that directory, and the Turn ends with the name of the grant or the reference and with what the person can do. The value is never named.

A Turn that would have completed fails when its files were not collected, because its result is not in the Workspace. Any other Turn keeps its own outcome.

## Premises

1. The files of a Worker are in the storage of its Thread. The end of a Sandbox removes no copy of them.
2. The Host reports the end of a collection only after its reader ended.
3. The Sandboxes of a Host process end with that process.
4. The two credentials that Core makes for one Worker end with that Worker, so a later collection does not look for those of earlier Workers.

## Effects

- `docs/core/runtime-model.md`: the section "One-Slot Closeout And Admission" is now "Turn Closeout And Sandbox Release", with new first paragraphs. Links to it in `docs/core/fault-tolerance.md` and in S5 are retargeted.
- `docs/core/retained-format-register.json`: the family "Workspace synchronization and snapshot chain" gets four causes of the outcome `unavailable`: `credential_in_files`, `check_values_unavailable`, `host_could_not_read` and `files_not_stored`. In the family "Sandbox release handoffs", an unavailable outcome also releases the Sandbox of a Worker whose final status Core accepted. No present value changes its meaning, and no stored value or field says how many Sandboxes a Host has or how many Turns a Sandbox has.
- The disposition `not_accepted` of an attempt, a present value, is now also written when an attempt closes whose Worker never got its start.
- `apps/nanocore/src/runtime/worker-files-credentials.contract.test.ts` and `apps/nanocore/src/runtime/worker-files-release.contract.test.ts`: own the end of the Turn, the record of the files, the return of the Sandbox and the work of the next Worker.

## Reasoning

A Sandbox is an object of a lower level than a Turn, so its lifetime cannot depend on the outcome of a Turn. The only fact that needs a hold is a reader that may still read: a second writer would change what it reads, and Core would record a state that never existed. That fact has an owner, a bound and an end, and the directory is all that it needs to hold. Today a Sandbox has no idle time, so it ends directly after its Turn; that is a setting and not a consequence of the Turn.

Known limits:

- A directory stays closed while Core cannot read the secret of an earlier Worker there. Nothing in it is deleted. A new grant for the same secret opens it. When the secret was revoked, nothing opens it, and the person makes a new Task. A rotated secret is the same case, because the Vault gives no time to an earlier version after a rotation.
- An Automation always works in the same Thread. When the secret of an earlier Worker there was revoked or rotated before its files were collected, each run ends with that reason and publishes nothing, and the way out is a new Automation.
- The five minutes count from the first try of the present Core process, so a restart of Core starts them again.
