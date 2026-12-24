---
status: Accepted
id: rejected_worker_control_is_not_listed
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "A rejected Worker control request is not listed in attention. The person uses the Turn outcome and the refusal."
discussion: "Gap row 58. The old evidence table has no reader and no writer."
supersedes: none
---

# A rejected Worker control request is not listed again

## Question

Release 0.2.0-rc.4 stored a rejected Worker control request and listed it in attention, with an action that opened the Thread. The table is still declared, and nothing writes or reads it. Must that list come back?

## Options

- Write the rejection again and project it. Rejected. It would copy the old store, and the current refusal is already the HTTP answer of the control route. No retained record of those refusals exists to project.
- Drop the unused table in this row. Rejected. Removing a declared table is a storage change this row does not need, and nothing here reads it.
- Do not restore the list. A person uses the Turn outcome and the HTTP refusal. Chosen.

## Criteria

Engineering Doctrine D-P5 and D-P15. Attention returns a row only when this caller may take part, and offers an action only if the command would accept it. There is no stored rejection to take part in.

## Choice

Attention does not grow a rejected-control row. Denied scheduler admissions and unknown execution attempts stay listed, as they are now. A person reads the outcome of the Turn and the refusal the control route already returned.

## Premises

1. No current module writes `worker_control_rejected_evidence`.
2. The control route answers a refusal on the request. It does not keep a second record for attention.

## Effects

- No change to the control route, and no new stored field.
- The declared table stays unused. A later owner may remove it when nothing else names it.
- A person does not get an attention row for a refusal that was only an HTTP answer.

## Reasoning

Projecting a row with no record would invent a success. Copying the old writer would be a second store of a fact the route already answered.
