---
status: Accepted
id: knowledge_trace_formats
date: "2026-12-12"
level: L2
decider: SUPERVISOR
ruling: "rr-fmt-kc-trace (2eede023-e9d5-457a-a29a-5249ac4e91f3)"
discussion: "Knowledge and Context audit review, KC-01 and KC-06a"
supersedes: none
---
# Preserve Retrieval Evidence and Context Package Hash Inputs

## Question

How can Workspace transfers preserve the reason a page was excluded and keep a Worker Context Package verifiable after a descriptive addition?

## Options

- Reconstructing exclusions from current pages loses the facts that governed the original query.
- Sorting keys into a new JavaScript object lets JSON serialization reorder integer-like keys. Freezing this behavior requires another encoder.
- Read the existing optional detail in retained v1 and use the protocol encoder for both production and verification. Chosen.

## Criteria

The Knowledge contract in `docs/core/knowledge.md` requires exclusion evidence. The retained record and hash rules in `docs/core/contract-evolution.md` require preservation of existing evidence and a stable input for each identifier.

## Choice

The retained retrieval trace reader accepts the writer's seven diagnostic values and preserves absence. The Worker Context Package owner uses `canonicalJsonText` for both writing and checking canonical bytes.

## Premises

- KC-01 found that publishing preserved the detail but decoding stripped it before export.
- KC-06a found that current writers emit fixed keys. Open extensions can contain keys such as `10` and `2` whose code-unit order differs from numeric order.

## Effects

- `apps/nanocore/src/storage/retrieval-trace-retained-v1.ts` includes optional `excludedPage.eligibilityReason` in the existing v1 payload.
- `apps/nanocore/src/context/worker-context-package.ts` uses the protocol encoder for the manifest, inventory root, policy digest, trace identifier, metadata and source identity comparisons.
- `scripts/structure-baseline.json` drops the allowance for the removed Context Package encoder.

## Reasoning

Only the original selection can supply an exclusion detail. It grants no access. The same canonical bytes now feed the producer and verifier, including extension keys. A fixed current-writer example preserves its manifest hash, inventory root, trace identifier and metadata hash.
