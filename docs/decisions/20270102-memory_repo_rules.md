---
status: Accepted
id: memory_repo_rules
date: "2027-01-02"
level: L1
decider: SUPERVISOR / C-LEAD-GPT-2
ruling: "ENG-MEMORY-OFF-1231, ENG-DROP-OLD-NOW-1226, SUP-A1-DATA-KEEP-1226, ENG-A1-CARRY-1231, ENG-UPGRADE-IN-PLACE-0101"
discussion: "memory-repo-rules-1231: move four accepted rules from retired agent memory into their owning repository documents"
supersedes: none
---

# Record four repository rules from retired agent memory in their owning documents

## Question

Retiring agent memory (`ENG-MEMORY-OFF-1231`) identified four accepted engineering and mediation rules that were previously kept only in agent memory and were absent from their repository owners. Where does each rule belong, what existing authority governs it, and what boundaries stay unchanged?

## Options

- Leave the four rules only in external coordinator logs or retired memory archives. Rejected. Builders, test authors, and reviewers read `docs/core/` and `docs/roles/` as the authoritative repository homes (`DM-1`, `R-2`), so rules kept only outside the repository drift or get re-litigated.
- Add a new L2 Core anchor for auxiliary Gateway requests or authorize broad pre-v0.2.0 data resets and retroactive enum renames. Rejected. Recording already-accepted behavior at level L1 grants no new Core obligation, no new reset right, and no retained-format migration; each restatement must stay strictly inside its existing accepted owner and ruling.
- Place each rule in its single owning repository document (`docs/core/mediation.md`, `docs/roles/test-author.md`, and `docs/roles/builder.md`) with scope explicitly bounded by existing accepted decisions and anchors. Chosen.

## Criteria

Engineering Doctrine D-P2, D-P4, D-P5, D-P6, D-P13, and RT-5 require one authoritative home per rule (`DM-1`), verifiable rule traces (`P-25`), and clear boundaries around retained formats (`A-EVO-18` through `A-EVO-28`).

## Choice

This L1 record documents four restatements of already-accepted decisions and grants no new reset right, retained-format exception, or Core obligation:

1. **Primary versus auxiliary Gateway model and effort binding (`docs/core/mediation.md`, under `## Model Routing`, after `A-MED-41`, wording approved by `C-LEAD-GPT-2`):** Clarifies the existing relationship between Turn selection (`apps/nanocore/src/llm/gateway-routes.ts`, `apps/nanocore/src/internal-agents/gateway-provider.ts`, `apps/nanocore/src/llm/title-generation.ts`) and `A-PRT-129` through `A-PRT-131` in `docs/core/protocol.md` without adding or changing any anchor ID. Primary Worker inference uses the Turn's fixed root Logical Model and refuses another model, whereas auxiliary Worker requests (validated `prewarm`, `compaction`, or runtime-native child requests) choose from the Worker's admitted Logical Models while staying attributable to the Turn; public Gateway calls, internal roles, and infrastructure tasks such as Thread naming use their own admitted model selections. Primary inference gives precedence to the Turn's recorded reasoning effort over requested effort; auxiliary inference gives precedence to requested effort, falling back to the single present value when only one is supplied and leaving the Turn unchanged when fitting to serving-model capabilities. Rejected alternative: claiming auxiliary calls never fall back to recorded Turn effort or requiring a wire flag on internal callers, which would misstate current Gateway behavior.
2. **Test collection reconciliation (`docs/roles/test-author.md`, `TA-16`, traces to `D-P13`):** Authority: `ENG-MEMORY-OFF-1231`. Before a storage, harness, or test topology change, record the expected test files and cases, and after the change reconcile them with what the runner collected, executed, and excluded, reporting every unexplained omission or skip. Rejected alternative: relying solely on `scripts/ci-l0-l2.mjs` shard inventory checks or equal case counts, which cannot detect a missing case replaced by a new one or a file silently dropped before a change; `V-3` and `V-10` remain the owners of deciding-path and skip rules.
3. **Prospective naming of retained enums and durable labels (`docs/roles/builder.md`, `BU-12`, traces to `D-P4, D-P2`):** Authority: `ENG-MEMORY-OFF-1231`. Applies prospectively to each new project-defined retained enum value, schema discriminator, status, or label: use a complete descriptive name (prefer one word, keep product names together, lowercase hyphen-separated multiword names where the owning format permits) instead of abbreviations or opaque codes. Rejected alternative: retroactively renaming existing stored values or overriding externally specified formats, which would violate `DA-1` and `DA-2`.
4. **Temporary pre-v0.2.0 removal of retired stored forms (`docs/roles/builder.md`, `BU-13`, traces to `D-P4, D-P5, RT-5`):** Authority: `ENG-DROP-OLD-NOW-1226`, `SUP-A1-DATA-KEEP-1226`, `ENG-A1-CARRY-1231`, and `ENG-UPGRADE-IN-PLACE-0101`. Until `v0.2.0` final, when an approved storage replacement retires a stored form, delete that form and its obsolete code in the same unit without adding a product conversion, backfill, legacy reader, or fact-loss proof. For `a1`, handle any necessary conversion of affected data in a separately authorized one-off operator step while preserving in-place upgrades when formats are unchanged (`ENG-UPGRADE-IN-PLACE-0101`). [Retained Data Continuity](../core/contract-evolution.md#retained-data-continuity) (`A-EVO-18` through `A-EVO-28`) continues to govern preservation and resets; this temporary rule ends when `v0.2.0` final ships. Rejected alternative: mandating export/import on every upgrade (contradicting `ENG-UPGRADE-IN-PLACE-0101`) or relying on `A-EVO-18` alone to reset live `a1` data.

## Premises

- Every statement in `docs/core/mediation.md` was verified against current NanoCore Gateway code on `origin/dev` (`a103d7c54a`).
- Existing `docs/roles/` rule tables enforce unique IDs and valid intent-document traces through `tests/agents-rules-structure.test.mjs`.

## Effects

- Updates `docs/core/mediation.md` (`## Model Routing`), `docs/roles/test-author.md` (`TA-16`), and `docs/roles/builder.md` (`BU-12`, `BU-13`).
- Adds this decision record (`docs/decisions/20270102-memory_repo_rules.md`).

## Reasoning

Moving these four accepted rules into their owning repository documents removes reliance on retired agent memory while keeping every boundary aligned with live code, existing Core anchors, and the `v0.2.0` continuity rules.
