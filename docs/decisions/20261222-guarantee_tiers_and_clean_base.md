---
status: Accepted
id: guarantee_tiers_and_clean_base
date: "2026-12-22"
level: L2
decider: engineer (ENG-TIER-NOT-DELETE-1222, ENG-NO-CONVERSION-PRE020-1222, and 2026-12-22 clean-base deletion sprint ruling)
ruling: ENG-TIER-NOT-DELETE-1222
discussion: "Clean-room architecture assessment CR-ARCH-1222 (2026-12-22) and engineer rulings on 2026-12-22"
supersedes: none
---
# Guarantee tiers and clean-base deletion sprint

## Question

How should OpenKit bound the guarantee level across its 768 Core anchors so the foundation converges to one write path and one transition mechanism without deleting known edge cases from design memory, and how should the repository remove superseded layers and unneeded mechanisms before v0.2.0 final?

## Options

- Delete rare edge-case anchors from `docs/core/*.md` along with their implementation code. Rejected by `ENG-TIER-NOT-DELETE-1222` because deleted edge cases are rediscovered in later reviews and repeatedly re-litigated.
- Keep all 768 anchors at one uniform enforcement level and continue adding guards and ratchets per record kind. Rejected because clean-room assessment CR-ARCH-1222 showed that cluster-grade guarantees on a single-server product drove NanoCore from 275k to 464k production lines (+69%) while operations grew 3%, with three stacked foundation layers and 735 review-enforced anchors.
- Define three guarantee tiers in `docs/core/doctrine.md`, assign every existing Core anchor a tier without deleting any edge-case knowledge, apply the same tiering and review rules to future promises, and execute a dedicated clean-base deletion sprint from tag `ref/pre-clean-20261222` to remove Tier 3 automation, older superseded layers, disabled features, count-only ratchets, and internal tests while leaving one generic write and transition shape proved end to end. Chosen.

## Criteria

Product Vision (minimal Core, small codebase, minimal implementation first; sections 9.3 and 10), Engineering Doctrine `D-P4`, `D-P5`, `D-P6`, `D-P8`, `D-P12`, `D-P15`, ranked trade-offs 1, 4, 5, and 7, and engineer rulings `ENG-TIER-NOT-DELETE-1222`, `ENG-NO-CONVERSION-PRE020-1222`, and the 2026-12-22 clean-base deletion sprint ruling.

## Choice

`docs/core/doctrine.md` defines the three guarantee tiers (`Guarantee Tiers`): Tier 1 (always: authorization and authority, secrets, durability of accepted user content, and no invented outcome), Tier 2 (only at a real process or network boundary: Core to NanoHost, Core to a Worker, Core to an external platform, provider, client, or Channel, or a storage file on disk across a restart; an in-process worker thread or two databases inside one Core process are not Tier 2 boundaries), and Tier 3 (rare cases in the supported single-server deployment for an individual or a team of three to five: the case stays documented, the system reports it visibly as unknown so a person decides through the existing human exit, and no automatic proof, settlement, read-back, retry, or recovery machinery is built for it).

Every one of the 768 Core anchors across the ten anchored Core documents receives an explicit `tier 1`, `tier 2`, or `tier 3` tag in its trace parenthetical, and `docs/core/README.md` updates the canonical anchor syntax and open-test-gap definition so Tier 3 anchors stay documented without requiring automated proof tests. `docs/core/fault-tolerance.md` aligns its mechanism wording with `docs/core/doctrine.md#guarantee-tiers` so shared foundation mechanisms replace per-owner hand-written copies.

Future promises and guarantees of the same kind receive a tier under the same standard. Under the review rule in `docs/core/doctrine.md`, a review finding about a case already classified as `tier 3` is not a finding unless it supplies evidence that the case is not rare in the supported deployment, in which case the finding requests re-tiering rather than adding Tier 3 automation.

Under `ENG-NO-CONVERSION-PRE020-1222` and the 2026-12-22 clean-base sprint rulings, v0.2.0 is a fresh-install breaking release with no real-use data requiring conversion; tables, stores, codecs, record kinds, older layers, disabled features, Tier 3 automatic machinery, and internal tests may be removed freely from branch `dev` (anchored at tag `ref/pre-clean-20261222`), recording removed persisted record kinds and any Tier 1 regrowth items in the sprint ledger. Mixed anchors follow the scoping rule in `docs/core/doctrine.md#guarantee-tiers`: ordinary obligations and authority rechecks stay enforced at Tier 1 or Tier 2, intra-process clauses never authorize distributed handoff or version-negotiation machinery, and genuinely rare failure paths stay visible with their existing human exit.

## Premises

- Supported deployment scale is one Core server for an individual or a team of three to five people (`docs/product-vision.md` section 2).
- `docs/product-vision.md` and `docs/engineering-doctrine.md` remain unchanged.
- Tag `ref/pre-clean-20261222` preserves every deleted design, implementation, and test for historical reference.
- v0.2.0 ships as a fresh install with no pre-v0.2.0 real-use data conversion obligation (`ENG-NO-CONVERSION-PRE020-1222`).

## Effects

- Updated: `docs/core/doctrine.md` (added `Guarantee Tiers` section, `Guarantee tier` term, and tier tags on `A-DOC-1`..`A-DOC-19`).
- Updated: `docs/core/README.md` (updated `Anchors` trace-tag syntax and open-test-gap rule; added `Guarantee tier` to Canonical Term Index).
- Updated: `docs/core/fault-tolerance.md` (aligned shared-mechanism reference to `docs/core/doctrine.md#guarantee-tiers`; added tier tags on `A-FLT-1`..`A-FLT-97`).
- Updated: `docs/core/contract-evolution.md` (`A-EVO-1`..`A-EVO-97`), `docs/core/generative-apps.md` (`A-GEN-1`..`A-GEN-35`), `docs/core/identity.md` (`A-IDN-1`..`A-IDN-31`), `docs/core/policy.md` (`A-POL-1`..`A-POL-127`), `docs/core/protocol.md` (`A-PRT-1`..`A-PRT-133`), `docs/core/sandbox.md` (`A-SBX-1`..`A-SBX-81`), `docs/core/storage.md` (`A-STO-1`..`A-STO-120`), and `docs/core/vault.md` (`A-VLT-1`..`A-VLT-28`).
- New: `docs/decisions/20261222-guarantee_tiers_and_clean_base.md`.

## Reasoning

Keeping all 768 anchors while separating Tier 1 invariants, Tier 2 real-boundary contracts, and Tier 3 documented human-exit cases breaks the feedback loop where every rare distributed-systems edge case generated hand-written per-kind recovery machinery. Putting the standard in `docs/core/doctrine.md` and tagging every anchor inline makes the tier visible at the exact point where builders and reviewers read each promise, without creating a duplicate tier registry that could drift from Core prose.
