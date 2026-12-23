---
status: Accepted
id: turn_observation_room
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222, after a clean-room design by an independent consultant
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; ENG-CLEANROOM-ON-REJECT-1222; CR-OBSERVATION-LIMITS-1223"
discussion: "CLEAN-BASE-1222, record of what is observed during a Turn"
supersedes: none
---

# The announcement of content tells exactly what the content will cost

## Question

A Turn keeps a limited record of observations. Content arrives in parts of unknown size after an announcement. How does Core know at the announcement that all of it will fit, without refusing content that would have fitted?

## Options

- Count the rows as they come. Content that was let in can then find no room. Rejected.
- Keep a large part in two rows and reserve the most rows that any division can need. The reservation is more than the content uses, and the number depends on how storage divides a part. Two versions of this failed review. Rejected.
- One row for each part, with its bytes beside the record. The announcement names the number of parts, so it names the number of rows. Chosen; the independent design came to the same rule.
- Reserve each row with the exact digits of its later sequence, and store the numbers of a part as text of a fixed width. It is exact to the byte, but every reader must repeat the calculation. Rejected: a number counts with the most digits that it can have, which gives the same guarantee.
- Count the receipts of the Worker channel, too. They describe every event of that channel, are bounded by it, and do not say that something was kept. Rejected.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. The deciding properties are that content which was let in always fits, that a reader can compute the count from the stored rows, and the smallest mechanism that does both.

## Choice

- Rows: one for an observation, one for each announced part, one for the end of the content. At most 4,096.
- Metadata: the UTF-8 size of each record without the text of its body, at most 8 MiB. Sequence, running total, and the place, length and digest of a part count with a fixed width. So the stored records never take more than what is counted.
- Bodies: decoded bytes, at most 64 MiB. Announced content counts in full from its announcement, also when it ends as a gap.
- The bytes of a part are in the column `content` of its row, and the record holds their length and digest. A gap removes the bytes and the digest, and gives back the room of the parts that did not come.
- One input is one observation. The first that does not fit closes the record, and the summary counts exactly that one.
- Whoever lists the observations of a Turn gets the summary of the omission with them.

## Premises

- A-1. The parts of content arrive in order, and one part holds at most 49,152 bytes.
- A-2. All rows of one Turn are in one database and are written by one writer, so a running total in the last row cannot disagree with the rows.

## Effects

- The migrations `core/0002_observation_content` and `workspace/0003_observation_content` add the nullable column `control_work_observations.content`.
- The [retained format register](../core/retained-format-register.json) describes the row and its reader in the family Work observations, and the two migrations.
- The accounting of legacy:docs/specs/20260921-work_data_retention_format.md, Turn Collection Cutoff, applies with the counts above. The bound for calls without an answer belongs to the last observation of a Turn, which this runtime does not write yet.

## Reasoning

The earlier attempts failed because the unit of the count was a detail of storage. With one row for each part, the unit is what the sender announces, and the reservation needs no estimate.
