---
status: Accepted
id: retrieval_trace_navigation_overview_delivery
date: "2026-12-26"
level: L2
decider: ENG-FORMAT-GRANT-020-1224 (QUALITY-LEAD stored-format YES; REVIEW-ACCESS-CONNECT-KNOWLEDGE GPT review YES at bcef2b70e4)
ruling: "Authorized under ENG-FORMAT-GRANT-020-1224 (QUALITY-LEAD stored-format YES; REVIEW-ACCESS-CONNECT-KNOWLEDGE GPT review YES): add optional `delivery: 'navigation-overview'` on `KnowledgeRetrievalTraceSchema.selected[]` entries so Assistant navigation-overview provenance survives history replay without query-text ambiguity while absent `delivery` means full delivery and unknown values fail closed"
discussion: "Sprint K2 Knowledge in use: Assistant navigation overview trace delivery mark"
supersedes: none
---
# Per-page `delivery: 'navigation-overview'` mark on persisted Knowledge retrieval traces

## Question

The Personal Assistant receives a fresh per-Turn navigation overview listing readable page titles and descriptions from Workspace Knowledge, Server Knowledge, and Personal Memory (`A-KNW-19`, `A-KNW-27`). Pages delivered only through this navigation overview must notify later answers (and stop running Turns) when masked, forgotten, hidden via a forgotten Source, closed to the audience, or marked sensitive, without flagging plain text edits or ordinary removals. Identifying overview-only traces by hashing a sentinel query string fails when `thread_history_read` re-records mixed full and overview-only dependencies under a history query, and collides if a caller searches for that literal string. How should persisted retrieval traces distinguish overview-only entries from full page reads?

## Options

- A. Add optional `delivery: z.literal('navigation-overview').optional()` strictly on `KnowledgeRetrievalTraceSchema.shape.selected` elements (`packages/protocol/src/models/knowledge-records.ts`), omitted on full page reads and excluded from `KnowledgeRetrievalCandidateSchema` / `KnowledgeRetrievalResponseSchema`. Chosen.
- B. Keep identifying overview-only traces by matching `requestDigest` against a sentinel query string. Rejected. Loses the distinction on `thread_history_read` replay (especially mixed history results containing both full and overview-only dependencies) and collides with ordinary searches for that literal string.
- C. Add a new top-level trace kind or a separate storage file family for navigation overviews. Rejected. Violates DA-3 and cannot represent mixed full + overview-only pages inside one `thread_history_read` trace without splitting a single read across multiple trace files.

## Criteria

Engineering Doctrine D-P6 (one home per fact, directly beside each delivered page), D-P15 / A-KNW-27 (masking, forgetting, and audience closure always fail closed), and DA-2 (additive optional field on retained JSON records, closed core values fail closed, earlier Cores remain compatible via `.strip()`).

## Choice

1. `KnowledgeRetrievalTraceSchema.shape.selected` elements (`packages/protocol/src/models/knowledge-records.ts`) carry optional `delivery: z.literal('navigation-overview').optional()`. `KnowledgeRetrievalCandidateSchema` and `KnowledgeRetrievalResponseSchema` do not include `delivery`, so search responses and OpenAPI contracts do not change.
2. Omitted `delivery` means the page was given in full (including all pre-update retained traces). `'navigation-overview'` means only the page's navigation-overview line was shown. Any other value fails closed in `KnowledgeRetrievalTraceSchema` and `KnowledgeRetrievalTraceReaderSchema`, so the Turn reads as record-lost / unchecked (`isChecked: false`) with no fallback.
3. Earlier Cores (`v0.2.0-rc.6`, `rc.7`, and earlier `dev`) already apply `.strip()` to `KnowledgeRetrievalTraceReaderSchema.shape.selected` elements, so they ignore `delivery: 'navigation-overview'` conservatively and treat the entry as given in full (warning more often on edits, never less on withdrawals). Workspace archives carry trace files verbatim, so `delivery` appears there as well.
4. `apps/nanocore/src/knowledge/knowledge-given.ts` deletes the sentinel query constant (`ASSISTANT_NAVIGATION_OVERVIEW_QUERY`) and `isNavigationOverviewTrace`, copies each page's `delivery` on `thread_history_read` rereads through `recordGivenPages`, keeps both entries when a Turn received a page both via navigation overview and in full so the full entry still governs edit warnings, and routes every overview-only check through one `deliveredOverviewPageWithdrawal` decision.

## Premises

1. No previous release or `dev` commit persisted traces relying on `ASSISTANT_NAVIGATION_OVERVIEW_QUERY`, so no compatibility reader for the removed sentinel query is needed (`DA-1`).
2. `KnowledgeRetrievalTraceReaderSchema` retains `.strip()` on `selected[]` elements for unrelated descriptive additions while validating the closed literal union of `delivery`.

## Effects

- `packages/protocol/src/models/knowledge-records.ts`: add optional `delivery: z.literal('navigation-overview').optional()` to `KnowledgeRetrievalTraceSchema.shape.selected` elements only.
- `packages/protocol/src/retained.test.ts`: prove literal stored JSON traces with `delivery: 'navigation-overview'`, without `delivery`, and with an unknown `delivery` value, plus refusal on `KnowledgeRetrievalResponseSchema`.
- `apps/nanocore/src/knowledge/knowledge-given.ts`, `apps/nanocore/src/knowledge/assistant-overview.ts`, `apps/nanocore/src/knowledge/assistant-overview.contract.test.ts`: persist and read `delivery: 'navigation-overview'`, remove `ASSISTANT_NAVIGATION_OVERVIEW_QUERY` and `isNavigationOverviewTrace`, preserve mixed dependencies across `thread_history_read`, and cover literal stored traces and literal `"assistant:navigation-overview"` searches.
- `docs/core/retained-format-register.json`: document `selected[].delivery` under `Thread and Turn records`.

## Reasoning

Storing `delivery: 'navigation-overview'` directly beside each selected page in the existing retrieval trace makes every persisted trace self-describing, eliminates query-text collisions by construction, preserves mixed full and overview-only dependencies cleanly across `thread_history_read`, and stays strictly additive and fail-closed under `DA-2`.
