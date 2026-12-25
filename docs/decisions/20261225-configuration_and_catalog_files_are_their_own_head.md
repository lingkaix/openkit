---
status: Accepted
id: configuration_and_catalog_files_are_their_own_head
date: "2026-12-25"
level: L2
decider: Engineer
ruling: "ENG-STO43-WORDS-1225, option A: the words of A-STO-43 match the revision check of the files for authored configuration and the resource catalog; no head tables in SQLite and no code"
discussion: "Issue #767, points 1, 2 and 3"
supersedes: none
---
# Configuration and catalog files are their own head

## Question

A-STO-43 says that a database head selects the revision admitted for use. Authored configuration files and the resource catalog have no such head: Core compares the revision of the file on each save and then replaces the file. Which of the two is right?

## Options

- A. Change the words of A-STO-43, so that for these files the file itself is the head. Chosen.
- B. Add head tables in SQLite for configuration and catalog. Rejected. A second head beside a file that people also edit by hand can disagree with that file, and it needs new stored formats and a repair path.

## Criteria

Engineering Doctrine D-P5 and D-P6: one home for each fact and no durable record without a present need.

## Choice

For authored configuration and the resource catalog, a request that changes or deletes the file names the revision from which it started and is refused when the file has another one, and a change replaces the file in one atomic step. Everything else in A-STO-43 stays, also its tier. Content with a database head, for example an Artifact version or a Knowledge notebook, keeps the old rule.

## Premises

1. The revision of a configuration file is the SHA-256 digest of its content. The revision of the resource catalog is a number in the file that each save raises by one. Core text says "revision" for both, because the kind of revision is a detail of the code.
2. A person can still edit a configuration file by hand. The promise is about requests to Core.
3. Core compares the resource catalog with the Audit records of its publications before it uses or changes a published entry. These records prove the file; they do not select another revision. This change does not touch that check.

## Effects

- `docs/core/storage.md`: A-STO-43 names the two kinds of head and the check on a save. Its list of enforcers gets the case about a delete that meets a newer save of a configuration file.

## Reasoning

The files already protect a newer save from an older one. The promise asked for a structure that nobody needs, and a reader could take its absence as a defect.
