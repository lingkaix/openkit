---
status: Accepted
id: schema_report_dependency_families
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, 2026-12-22 23:01Z, the schema report keeps its four families"
discussion: "CLEAN-BASE-1222 review 771aa62d of 0b56cccb4, finding B1"
supersedes: none
---

# A schema report lists only records that a schema can make invalid

## Question

The archived governance rules require a dry run of a Scope Schema change against pages, Sources, maintenance records, Proposals, indexes and trace references. What does the report of `knowledge.schema.preview` say about maintenance records and trace references, which no schema can make invalid?

## Options

- Scan every maintenance record and every trace, and list each as valid. Rejected. The scan grows with the whole history of a Workspace, its result is known before it starts, and it can fail on an old file that has nothing to do with the schema.
- Remove the two families from the report. Rejected. The report has a retained form, and a reader could not tell a family without dependencies from a family that nobody considered.
- Keep the two families, complete and without records. Chosen.

## Criteria

Engineering Doctrine D-P5 and D-P6. Repository rules Q-2 and DM-8.

## Choice

The report keeps its four families. A family is complete when it lists every record that the asker may see and whose validity depends on a schema. `proposals` and `indexes` are computed. `maintenance` and `trace-references` are complete with no records.

## Premises

1. A maintenance record names what was done and its outcome. It names no schema and is not checked against one when it is read.
2. A retrieval trace or a trace of a Context Package names the exact revision and digests that were used. The archived rules say that these traces remain history when a schema changes.
3. Pages, Source pointer pages, indexes and undecided Proposals are checked against the schema in force, so the report computes them.

## Effects

- Archived governance rules (`legacy:docs/specs/20260702-knowledge_store_governance_rules.md`, Format And Schema Contract, step 2): the dry run covers maintenance records and trace references by this rule, without a scan.
- `apps/nanocore/src/knowledge/knowledge-upkeep.ts`: states the rule at the two families.
- `apps/nanocore/src/knowledge/knowledge-upkeep.contract.test.ts`: the case for `knowledge.schema.preview` shows both families with a retained trace of a page that the candidate schema refuses.
- `apps/nanocore/src/knowledge/README.md`: describes the report.

## Reasoning

A person reads the report to learn what a change would break. Records that cannot break add length and cost, and they hide the ones that can.
