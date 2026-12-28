---
status: Accepted
id: workspace_collection_read_limits
date: "2026-12-28"
level: L1
decider: SUPERVISOR
ruling: "SUP-M7-SCAN-SUCCESSOR-1228 (5c1d9874), confirmed for m7-files-1227 by LINE-M"
discussion: "#1131, M7 independent review of 8899a223b6, finding 5"
supersedes: "workspace_collection_resource_limits (regular-file source content only)"
---
# Count changed Worker files separately from scan reads

## Question

Can a Worker return a small change when the unchanged files alone exceed the change limit?

## Options

- Keep one 256 MiB read limit per scan. Rejected because comparison alone can exhaust it before the Host sees the change.
- Count changed files only. Rejected because a large tree or a second read of the same file would consume unbounded input.
- Bound changed content per collection and actual source reads per scan. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15; A-STO-44 and A-STO-107.

## Choice

One collection admits 256 MiB of changed regular-file content. Each scan admits 2 GiB of source reads, including repeated reads. Validation reuses the first scan's charge for the same content at the same path, not a second allowance. The 120-second deadline and the independent physical store, candidate, entry and metadata limits stay in force.

## Premises

1. A capture compares the working directory with the previous head. Equal length does not prove equal content.
2. The Host reads a file again when comparison and storage need separate passes. A validation scan can observe different bytes.

## Effects

- The regular-file source-content sentence of the archived `20260801-nanohost_workspace_data_boundary.md` line 113 alone is replaced by `apps/nanohost/src/workers/workspace_collect.rs`: `MAX_SOURCE_BYTES`, `MAX_SCAN_BYTES`, `begin_attempt`, `scan_with_ignore`, `load_ignore`, `hash_or_reuse_fd`, `StdinFeeder::step_write`, `fail_delivery` and the `m7_` collection cases. No retained format or transport changes.
- `packages/storage/src/byte-store.ts`: `ByteStore.delete` takes the executor reference; `ByteStoreLeaseManager` owns the clock and includes the Knowledge Base in issuance, validation and audit. `byte-store.test.ts` checks A-STO-44, A-STO-107 and A-STO-108 through the package entry.
- `apps/nanocore/src/knowledge/pending-tells-isolation.contract.test.ts` checks maintenance and reselection after Audit repair. `delivered-context-lineage.contract.test.ts` checks the Assistant Item against the page revision and its export under A-KNW-18, A-KNW-19 and A-KNW-30.

## Reasoning

The existing attempt owns staged objects across both scans. Their path and object ID distinguish a repeated observation from new content. The scan counter instead follows each read of the opened file.
