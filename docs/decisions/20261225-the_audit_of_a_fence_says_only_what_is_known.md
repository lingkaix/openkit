---
status: Accepted
id: the_audit_of_a_fence_says_only_what_is_known
date: "2026-12-25"
level: L1
decider: Clean base sprint primary
ruling: "ENG-FORMAT-GRANT-020-1224: a new stored format of v0.2.0 is agreed by a format committee; result of the committee for row format-review-fence-discord-1225 of 2026-12-25"
discussion: "Two members read the two Audit actions of the decision about a lost Host, each without the verdict of the other"
supersedes: none
---
# The Audit of a fence says only what is known

## Question

The decision that a Host never comes back is kept as two Audit events: the request and its outcome. Both stored under `ended` how much the decision ends, also when it failed and nothing ended. The JSON had no version, and the register did not say that the two events belong together. What do the events store, and what may a reader conclude?

## Options

- Keep `ended` in an outcome that succeeded. Rejected. Nothing reads it there, and `request` leads to the counts.
- Mark the JSON with the version of the Audit row alone. Rejected. All Audit events share that version, so this format could not change without them (A-STO-103).
- Treat an outcome of an unknown version as "not fenced". Rejected. It could say the opposite, and work would go on for a Host that is fenced (A-EVO-86).
- Compute the digest of the request again at each read. Rejected. The checks of the version, the Host and the person find the damage that matters.
- One name for one meaning, a version of its own, and a refusal of what a reader does not know. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15; A-STO-102, A-STO-103, A-EVO-85 and A-EVO-86.

## Choice

A request keeps the counts as `ends`, because nothing has ended yet, and has `schemaVersion` 1. An outcome keeps no counts. The public answer of `nanohost.fence` does not change. A count that a later release adds does not reach that answer. Another version, a damaged row, and an outcome that does not fit its request are refused with `recovery_required`. Where Core lists the Sandboxes of all Hosts, an outcome of another version is no proof that its Host is fenced: the Sandboxes of that Host keep their places, and the other Hosts go on. A refused call ends only its own request. The register names the meaning of the revision, of the time of an outcome and of its codes, and says that a retention rule keeps both events together.

## Premises

1. No release wrote these events, so no stored data changes.
2. Core writes at most one open request for a Host.

## Effects

- `docs/core/retained-format-register.json`, the entry "Decisions that a Host never comes back": the marker, the reader boundary and the limit.

## Reasoning

A person who reads one Audit event must not get a false fact, and a program that reads it must not guess. Both follow when each name has one meaning and a reader stops at what it does not know.
