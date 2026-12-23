---
status: Accepted
id: server_knowledge_head
date: "2026-12-23"
level: L1
decider: primary of CLEAN-BASE-1222
ruling: "CLEAN-BASE-1222, delegated mechanism decisions; ENG-FORMAT-OCP-1220 for additive formats"
discussion: "CLEAN-BASE-1222, operations without an owner"
supersedes: none
---

# The Core database says which revision of the Server notebook is published

## Question

Earlier releases took the published revision of the Server notebook from a branch of its Git repository, and kept Proposals and Reviews as files. An Audit row, a receipt and the branch could then disagree after a stop between them. Where does the state of the Server notebook live on the shared storage path?

## Options

- Keep the branch as the authority and repair the difference at the next start. Rejected: two effect domains would decide one fact, and a repair would have to guess.
- One generic table for all notebooks. Rejected: the Workspace, User and Core databases are separate, and the two existing tables hold accepted formats.
- A head and Proposals in the Core database, in the shape that User Memory has in the User database. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15. One transaction must hold the new head, its evidence and the decision of the person.

## Choice

- `server_knowledge_heads` names the published commit, the Knowledge Base and the digest of the Scope Schema. `server_knowledge_proposals` keeps each Proposal as it was made, with the ordered decisions about it.
- The commit and the originals of Sources are complete and synced before the database names them. The branch `published` follows the head and decides nothing.
- A notebook of an earlier release is taken over once, when the Audit proves that its published revision is the last one. Without the proof the answer is `recovery_required`.
- Only a person asks for maintenance of the Server notebook. The run is in one Thread that every administrator reads, so running work, whose conversation can have fewer readers, is refused.
- A page of the Server notebook cites Sources and pages of the Server only.
- A selection for the Knowledge Manager in a run of the Server has no retrieval trace, because a trace belongs to a Workspace. The observations of the Turn hold what its Tools returned.

## Premises

- P-1. All runs, Audit rows and receipts of the Server are in the Core database.
- P-2. A Git commit that no head names has no effect for a reader.

## Effects

- The migration `core/0003_server_knowledge` adds the two tables.
- The [retained format register](../core/retained-format-register.json) gets the family Server Knowledge published head, immutable Proposals and ordered Reviews, and the new range of the Core journal.

## Reasoning

The Workspace and the User notebook have their head in the database that also holds their evidence. With the same rule for the Server, one mechanism serves all three, and no state between two stores is left to interpret.
