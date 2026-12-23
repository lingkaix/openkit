---
status: Accepted
id: turn_observation_exact_room
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222, after a clean-room design by an independent consultant
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; ENG-CLEANROOM-ON-REJECT-1222; CR-OBSERVATION-LIMITS-1223, direction agreed 2026-12-23 02:00Z"
discussion: "CLEAN-BASE-1222, record of what is observed during a Turn; review of 07824952b"
supersedes: turn_observation_room
---

# The room of a Turn is counted from its rows, exactly

## Question

The [earlier decision](20261223-turn_observation_room.md) stores one row for each part of announced content. It counts some numbers with more digits than they have, stores a running total in the last row, and leaves out the receipts of the Worker channel and the calls without an answer. Is that enough for the accepted limits of legacy:docs/specs/20260921-work_data_retention_format.md, Turn Collection Cutoff?

## Options

- Keep the wider count. It refuses 128 records of 65,536 bytes, which are exactly the 8 MiB that the clause allows. Rejected.
- Keep the total in the last row, or in a column. It is a second source: a row without it starts the count at zero. Rejected.
- Add up the rows for each new observation. It reads up to 8 MiB for each one. Rejected.
- Count the rows once, keep the result in memory of the storage worker, and use it only while it ends with the row that is the last one. Chosen.
- Leave the receipts of the Worker channel out. The clause counts them: "Fit declared chunk and receipt work inside the same allowance." Rejected.
- Read the number of receipts from the store of the channel. It is another database, and the row says already that a Worker sent it. Rejected.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. The deciding properties are that equality fits each accepted limit, that one more does not, and that nothing but the stored rows decides it.

## Choice

- Units, at most 4,096: one for each row, and one receipt for each observation and each part that a Worker sends. Content of a Worker with k parts takes 2k + 3. The receipt for the first observation that is not kept is outside this number.
- Metadata, at most 8 MiB: the UTF-8 bytes of each stored record without the text of its body. Rows that announced content will still write count with their exact size, and with the digits of the next sequences.
- To make that size known, a part holds its place and its length as text of a fixed width.
- Bodies, at most 64 MiB: decoded bytes, and announced content in full.
- Calls without an answer: their list, as the last observation of the Turn will show it, is at most 61,440 bytes, and the rest of that observation at most 4,096. An answer gives the room of its call back.
- The limits are checked in this order: calls, units, metadata with the bound of one row, bodies.
- A reader gets the bytes and the digest of a part only after the whole content was published. This is true for the history and for an export.
- A gap removes the bytes of the parts and keeps their proof, so an exact repeat is answered as before and a changed one is refused. It gives back the room of what will not come.

## Premises

- A-1. The parts of content arrive in order, and one part holds at most 49,152 bytes.
- A-2. One storage worker writes all rows of a Turn, in one database.
- A-3. The channel of a Worker writes one receipt for each observation and part, also for parts of content that Core has given up.

## Effects

- The accounting of legacy:docs/specs/20260921-work_data_retention_format.md, Turn Collection Cutoff, applies in full at admission. The stop order after the limit, the allowance for a whole Workspace and the last observation of a Turn are not built yet.
- The [retained format register](../core/retained-format-register.json) describes the record of a part, and that no total is stored.

## Reasoning

The storage worker needs to count the rows again after a restart in any case. With that count there is no use for a stored total, and with exact sizes there is no difference between what is promised and what is stored.
