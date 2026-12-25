---
status: Accepted
id: knowledge_notebooks_use_sha256_and_okf_0_3
date: "2026-12-25"
level: L2
decider: Format committee of CLEAN-BASE-1222 under the grant of the engineer
ruling: "ENG-FORMAT-GRANT-020-1224: a new stored format of v0.2.0 is agreed by a format committee; result of the committee for row knowledge-git-native-1224 of 2026-12-25"
discussion: "Two members read the stored formats of the Knowledge sprint independently of each other; the owner of storage agreed to the order of the landings"
supersedes: none
---
# Knowledge notebooks use SHA-256 and OKF 0.3

## Question

Which format do the notebooks of a Workspace, of a person's Memory and of the server have in v0.2.0, and what happens to a notebook that an earlier build made?

## Options

- Keep SHA-1 objects and change later. Rejected. Every reference to a revision, in a Proposal, an Audit event or a Turn, holds the revision of the notebook, so a later change touches each of them.
- Convert an old notebook when Core starts. Rejected. No release promises these notebooks, and a conversion would stay in the product for one deployment. That deployment is carried over once, offline.
- Keep the schema of a notebook as a file beside it. Rejected. The pages of a revision and the schema that they were checked with could then come from different times.
- Refuse a page key that starts with `x-openkit-` and that Core does not know. Rejected. A page of a later build or of another tool can hold one, and an edit must not lose it.
- New notebooks with SHA-256, the schema in the tree of each revision, and pages of OKF 0.3. Old notebooks are closed and stay as they are. Chosen.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15; A-STO-102, A-STO-103 and A-EVO-18.

## Choice

A new notebook is a bare Git repository with SHA-256 objects and reftable refs, and Core needs Git 2.45 or later. A revision has 64 digits. Every new record and every live request takes only these. Stored Audit events, Turns, Items, Events and retrieval traces of an earlier build keep their revisions of 40 digits and stay readable. The schema of a scope stands in the tree of each revision and changes only through the operation that applies a schema or the import of a package. A page follows OKF 0.3, and the keys of OpenKit start with `x-openkit-`. Core writes who generated a page: `human:`, `agent:` or `process:openkit`, never a name or an address.

A notebook with SHA-1 objects answers `recovery_required`. Core changes no byte of it, and every other scope opens. The tables of the notebooks do not change here; they get their new form in one later change together with the new first migrations. No tag and no release is made between the two.

## Premises

1. No release of v0.2.0 exists, so the obligation of A-EVO-18 has not started for these notebooks.
2. The images of Core contain Git 2.47.

## Effects

- `docs/core/retained-format-register.json`, the entries "Workspace Knowledge published heads, Proposals and ordered Reviews", "User Memory published head, immutable Proposals and ordered Reviews" and "Server Knowledge published head, immutable Proposals and ordered Reviews".
- The revision type of a Knowledge notebook in `packages/protocol`: 64 digits for live values, 40 or 64 for retained ones.

## Reasoning

A revision id is a promise that lives in many records. It is cheap to choose it well before the first release and expensive after it. A notebook that Core cannot read is not damaged, and a person can still have it converted; to touch it would take that away.
