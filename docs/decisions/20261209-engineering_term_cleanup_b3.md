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

Sense check of every B3 line renamed to rollback copy, recovery staging directory, or credential exposure. Changed: `tests/stories/persistent-deployment-prerelease-update.story.md:42` and `skills/openkit-ops/references/nanocore-operations.en.md:19` were operator credential storage, now credential handling. Manual `:22` and `:285` were quarantined failed-Epoch roots, now the quarantined recovery set; `:379` is that set, a volatile quarantined recovery directory, recovery-quarantine, and quarantined recovery contents. `scripts/host-worker-update/operator-live.mjs:231` was SSH host-key verification. `nanohost-maintenance.py:70`, `:193`, `:315` and `nanohost-maintenance.test.py:519` were the attempted-start marker; `:423` resumes a previous attempt or rollback copy. Manual `:317` and `tests/README.md:131` were secured storage. `docs/cookbooks/persistent-live-acceptance.md:29` was the existing owner. Manual `:281` was the durable recovery location named in that sentence. `nanohost-maintenance.py:3` retains current maintenance evidence, and `:66` cannot resume from the existing guard or attempt files while its rollback-copy module phrase stays. `operator-live.test.mjs:17` is the operator-owned source tree. `nanohost-replacement.test.py:337` keeps the occupied recovery staging directory and adds the missing article. `host-procedure.test.py:100` was the retained-input metadata digest, now the public retained-input digest. Kept, because the words name a retained old payload or the private archive or host staging directory: `host-procedure.py:3`, `:5`, `:48`, `:87`, `:198`; `host-procedure.test.py:60`; `nanohost-replacement.py:1`, `:28`, `:37`, `:39`, `:42`, `:53`, `:149`, `:150`, `:169`, `:182`, `:194`, `:209`, `:221`; `nanohost-replacement.test.mjs:13`, `:14`; `nanohost-replacement.test.py:1`, `:60`, `:138`, `:165`, `:208`, `:273`, `:353`, `:378`, `:408`, `:493`; `operator-entry.py:5`, `:31`, `:86`, `:205`; `operator-live.mjs:40`; `operator-live.test.mjs:503`, `:694`; `update-nanohost.test.mjs:504`; `scripts/host-worker-update/README.md:21`, `:25`, `:67`, `:71`, `:75`; manual `:177`; `persistent-live-acceptance.md:31`; `nanohost-maintenance.py:162`. Credential exposure stays at `apps/web/README.md:514`, `ServerVaultSecretsPanel.test.tsx:13`, and `packages/worker-shim/src/adapters/codex.ts:170`. Credential handling stays at `scripts/release-post-smoke.mjs:186` and `docs/cookbooks/release.md:360`.
