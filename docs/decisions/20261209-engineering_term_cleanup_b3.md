---
status: Accepted
id: engineering_term_cleanup_b3
date: "2026-12-09"
level: L1
decider: engineer
ruling: ENG-TERMS-1209
discussion: "terms-audit r3; reviews/terms-audit-r3.md APPROVE 0"
supersedes: none
---
# Engineering term cleanup, batch B3

## Question

Which approved custody senses land in non-S5 code and operator text?

## Options

- Rename every custody sense, including S5 comments. Rejected: S5 comments wait for B4.
- Land R24a, R24b, and the non-S5 part of R24d. Chosen.

## Criteria

- ENG-TERMS-1209.
- Engineer ruling ENG-TERMS-KEEP-1209.
- terms-audit r3, section 4, batch B3.

## Choice

B3 renames the credential-exposure sense to credential exposure, the release-post-smoke phrase and the matching release cookbook line to credential handling, and the operator-update sense to rollback copy or recovery staging directory. The phase token becomes `old-payload-retention`, `custodyVerified` becomes `retentionVerified`, and `CustodyFence` becomes `RetentionFence`. Non-S5 holding comments use claim or owner. The codex-login comment claims the admission literals, which is that line's sense. R18 and N11 are dropped by engineer ruling ENG-TERMS-KEEP-1209: "primary" stays, and "BWM" stays as written. Neither term is retired.

## Premises

- none registered

## Effects

- Operator-update text under `scripts/host-worker-update/`, `skills/openkit-ops/references/nanocore-operations.en.md`, the persistent-live and release cookbooks, `tests/README.md`, and `tests/stories/persistent-deployment-prerelease-update.story.md`.
- Credential-exposure wording in `apps/web/README.md`, the two Vault panel tests, `packages/worker-shim/src/adapters/codex.ts`, `apps/nanocore/e2e/codex-login-activation.spec.ts`, and `scripts/release-post-smoke.mjs`.
- Claim and owner comments in the non-S5 storage and load-observe tests.
- R18 and N11 are dropped by engineer ruling ENG-TERMS-KEEP-1209 and are not applied.

## Reasoning

The approved audit splits custody by sense and leaves the raw `custod` report in place until the S5 residue is gone. Release-coupled operator output has no compatibility obligation, so the phase and verification tokens change with the text. S5 comments stay for B4.
