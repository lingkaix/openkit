---
status: Accepted
id: two_link_lists_are_deleted
date: "2026-12-25"
level: L1
decider: Documentation truth sprint primary
ruling: "SUPERVISOR brief docs-truth-sprint-1224: one home for each fact, delete first, and the counts of archive markers only fall; SUP-DOCS-DEPLOYMENT-DELETE-1224"
discussion: "Reading of the reference documents against the tree: the deployment and App API references in docs/ were lists of links, most of them to archived specifications"
supersedes: none
---
# Two reference documents that only listed links are deleted

## Question

The deployment reference and the App API reference in `docs/` pointed a reader to other documents. Most targets were archived. Are the two documents still useful?

## Options

- Point the links to current owners. Rejected. `docs/INDEX.md` and the operator manuals already lead there, so each list is a second copy that goes stale.
- Delete the two documents, and move the one fact that had no other home. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P12; `AGENTS.md` DM-1 and DM-2.

## Choice

The two documents end. The recommended size of a host that runs NanoCore and NanoHost together (2 CPU, 8 GiB memory, 30 GiB disk) moves to the guide for a first installation, and `apps/nanohost/deploy/host-manifest.json` decides it. The deployment reference said that an engineer resolves whether it stays a reference document. The engineer's direction for this sprint, to clean the documents now, and the ruling SUP-DOCS-DEPLOYMENT-DELETE-1224 answer that: it is deleted. The snapshot of version 0.1 of the Open Knowledge Format also ends: the product reads and writes version 0.2.

## Premises

1. No program reads the two documents or the old snapshot. The document check and the reachability check only listed their paths.
2. `apps/nanocore/src/knowledge/okf.ts` names the snapshot of version 0.2 and no other.

## Effects

- `AGENTS.md`, section DM, row Reference: the two paths leave the list.
- `scripts/validate-doc-model.mjs`: the two paths and the old snapshot leave the closed lists, so the check now refuses these files.
- `scripts/validate-agent-interface-reachability.mjs`: the two paths leave the list of documents that it scans.
- `docs/core/README.md` and `docs/core/communication.md`: the lines that pointed to the two documents end. No promise changes.
- `tests/support/host/AGENTS.md`, HM-4 and HM-6: each names the living owner in place of an archived specification: `docs/cookbooks/persistent-live-acceptance.md`, `apps/nanohost/deploy/host-manifest.json` and `apps/nanohost/deploy/install.sh`. The supported role and host combinations move from the archived specification to the section Supported Hosts of `skills/openkit-ops/references/getting-started.en.md`, unchanged, and HM-6 points there. The sentence in HM-6 that asked to check the profile against other copies ends, because the manifest is the only copy.

## Reasoning

A list of links helps only while somebody maintains it. The generated index does the same work without that cost.
