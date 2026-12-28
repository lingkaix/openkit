---
status: Accepted
id: agents_md_byte_cap
date: "2026-12-28"
level: L1
decider: engineer
ruling: "ENG-AGENTS-MD-16K-CAP-1228"
discussion: "q-quota-1228/rules-window.md"
supersedes: none
---

# Keep root AGENTS.md strictly below 16 KiB with a blocking check

## Question

How does root `AGENTS.md` stay loadable in full, with room for nested `AGENTS.md` files, after the entry-window move and at every later commit?

## Options

- Leave the size to review. Rejected because the engineer requires the limit to hold by mechanism, and the root grew to 36,059 bytes under review.
- Add a separate size script. Rejected because `scripts/validate-doc-model.mjs` already owns the root word ceiling and runs in `pnpm check:repo`; a second root-size owner would duplicate that home.
- Add a byte limit beside the root word ceiling in `scripts/validate-doc-model.mjs`, with the rule in root `AGENTS.md`. Chosen.

## Criteria

Engineering Doctrine D-P2, D-P6, D-P11 and D-P12.

## Choice

Root `AGENTS.md` stays strictly below 16,384 UTF-8 bytes. `scripts/validate-doc-model.mjs` counts the file's bytes, not characters, and fails at 16,384 bytes or more, so `pnpm check:repo` blocks the commit. Text that does not fit moves to a file that `AGENTS.md` references or to its owning role or guide file. The word ceiling stays unchanged.

## Premises

1. Measured load behavior: Codex loads 32 KiB combined across the root-to-working-directory `AGENTS.md` chain, where a nested file such as `tests/support/host` is about 8.9 KB; Antigravity loads about 24 KB; Claude Code and Pi loaded a 52 KB file whole, which is not their upper limit. A root below 16 KiB leaves room for nested files and for clients that are not measured.
2. The check has failed on a real historical miss: the dev root at `e852b3a7aa17` is 36,059 bytes.

## Effects

- `AGENTS.md` adds R-5.
- `scripts/validate-doc-model.mjs` adds `ROOT_BYTE_LIMIT` and `rootByteLimitErrors`, which its entry point runs before the document checks.
- `tests/doc-model.test.mjs` covers 16,383 bytes passing, 16,384 and 16,385 bytes failing, and a multibyte file that fails on bytes while it is below the limit in characters.

## Reasoning

A limit that only review enforces drifts, as the 36,059-byte root showed. The limit is not tied to one client: it sits below the smallest measured budget with room for nested rule files, so no harness-specific policy enters the repository. The root word ceiling already has a home in the document-model check, so the byte limit joins it there and blocks through the existing gate without a new script.
