---
status: Accepted
id: dev_wave_candidate_promotion
date: "2027-01-02"
level: L1
decider: SUPERVISOR 50f6ff73 / C-LEAD-GPT-2 faf883e1
ruling: "Design confirmation r4 for release-pipeline-one-command-0102 on 2027-01-02: agree release notes on dev before the candidate wave, promote the pinned dev wave directly to main without a release branch or second candidate build, and admit single-prerelease notes-prose reuse across the eight test jobs"
discussion: "brief release-pipeline-one-command-0102"
supersedes: none
---

# Promote a pinned dev candidate wave directly and admit single-prerelease notes-prose reuse

## Question

Cutting `v0.2.0-rc.12` drafted release notes by hand on a `release/<tag>` branch, required a complete branch candidate dispatch followed by a second complete `main` run after fast-forward, and treated a prose edit in `release-notes/<tag>.md` as a full cache miss requiring another 55-minute CI run. How should a `v0.2.0-rc.N` candidate draft and agree its release notes, qualify on `dev` without a `release/<tag>` branch or a second candidate build on `main`, and handle a post-wave prose correction to that pending prerelease's notes?

## Options

- Keep `release/<tag>` branches, duplicate branch-plus-`main` candidate runs, and post-tag edits to GitHub Release prose. Rejected. `verify-release` compares the published GitHub Release body byte-for-byte against committed `release-notes/<tag>.md`, and rebuilding unchanged candidate images and archives on `main` duplicates a proved wave without adding a new check.
- Allow broad `release-notes/v*.md` cross-commit reuse across any branch, tag, or direct stable release. Rejected. A broad glob can mask broken historical notes or altered compatibility manifests and would bypass the direct stable `main` gate on exact publishing commit `C`.
- Draft and commit `release-notes/<tag>.manifest.json` and three-section `release-notes/<tag>.md` (`## Changes since the previous candidate`, `## Upgrade`, `## Known issues` from `v0.2.0-rc.13` onward) on `dev` after a one-time `origin/main` history join, prove one pinned `dev` candidate wave `W` (complete `ci.yml` candidate dispatch plus build-mode `golden-path.yml` on `W`), fast-forward `main` to `W` while skipping candidate image and archive rebuilds when `W` is already admitted, and permit ancestor test-job reuse only when the single selected pending prerelease's `release-notes/<tag>.md` regular blob changed. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P11, D-P13, and D-P15.

## Choice

From `v0.2.0-rc.13` onward (including `v0.2.0` final and later tags), `scripts/release-notes.mjs` selects the three-section grammar (`## Changes since the previous candidate`, `## Upgrade`, `## Known issues`) strictly by parsed version tag while preserving historic two-section validation for `v0.2.0-rc.12` and earlier tags, refuses unresolved `[DRAFT:` markers, requires `### In-place forward migration` and recovery limits inside `## Upgrade` when `forwardMigration` is declared, and keeps stable `### Breaking operation changes` inside `## Changes since the previous candidate`.

Before the next candidate wave `W`, `dev` performs a one-time Git history join with `origin/main` so `origin/main` is an ancestor of `dev`. `pnpm release:prepare` (`scripts/release-prepare.mjs`) verifies remote tag identity and `origin/main` ancestry, refuses existing targets or untagged drafts in `release-notes/`, and creates `release-notes/<tag>.manifest.json` and `release-notes/<tag>.md` exclusively on `dev` before `W` runs.

Candidate `workflow_dispatch` (`gate=release-gate` or `gate=full`) on `dev` runs `release-preflight --candidate` with `origin/main` ancestry verification, native NanoHost builds, packaging, and fresh-host qualification without any non-`main` bypass, candidate Worker and App images, indexes, and CycloneDX SBOMs, `candidate-registry`, and `image-security-diagnostic`.

Publication paths never search workflow runs: one repository variable (`OPENKIT_STABLE_RELEASE`) and one parser (`parseReleaseGrant` in `scripts/release-preflight.mjs`) bind direct stable (`<tag>@<sha>:<runId>:<attempt>`) and prerelease (`<tag>@<sha>:<runId>:<attempt>:golden:<goldenRunId>:<goldenAttempt>`) tag runs to an explicitly named candidate run and attempt, and one owner (`readNamedCandidate` in `scripts/release-registry-evidence.mjs` paired with `observeGoldenBuildRun` in `scripts/release-observe.mjs`) derives publication inputs and the release catalog from `sha`, verifies the exact named `ci.yml` attempt, non-expired `registry-admission-<attempt>`, App-to-Worker binding, and live GHCR indexes for `scripts/ci-premerge.mjs --tag`, `pnpm release:clear`, `build-app-candidate`, and `release-security` (including existing-digest equality on already-present Worker images) without per-image artifact downloads. Only `main`-push `already_admitted` (`isCandidateAlreadyAdmitted`) may list completed runs on `sha` to skip duplicate candidate rebuilds.

Cross-commit test reuse (`ancestor != sha`) in `scripts/release-ci-reuse.mjs` applies only when the selected tag is an untagged pending prerelease (`selectedTag.includes('-')`, excluding direct stable), `release-notes/<selectedTag>.md` is a regular `100644` blob in both commits, and every other `release-notes/` entry and root-tree entry is byte-identical through the GitHub Git Trees API. Reuse covers the eight test jobs (`l0-l2-shards` excluding `static` across commits, `l0-l2-coverage`, `l0-l2-latency`, `nano-core-e2e`, `web-e2e-shards`, `smoke`, `app-image-admin-recovery`, and `nanohost-installer`, never `candidate-plan`) on `push` and on the first candidate `workflow_dispatch` (`attempt == 1` with no prior `workflow_dispatch` run on `sha`), preserving original `{sourceSha, sourceRunId, sourceAttempt, sourceJobId}` provenance.

Outside reads and artifact downloads on the release path use bounded three-attempt retries with per-attempt time limits and isolated temporary files, stopping immediately on definitive non-`429` `4xx` responses and recognized GHCR `NOT_FOUND` observations without replaying writes, and `pnpm release:clear` shares one CISA KEV snapshot across source and six-platform image admission.

## Premises

- Direct stable releases (`v0.2.0` and later `0.x` stable tags) retain their complete `main` candidate gate on exact publishing commit `C` (`docs/cookbooks/release.md`) without cross-commit test reuse or `already_admitted` skipping.
- Explicit publication authorization (`SUPERVISOR` grant for `v0.2.0-rc.N`; engineer reservation for stable releases) and tag-time finding, provenance, and native App smoke checks remain unchanged (`docs/decisions/20261225-prerelease_has_no_second_admission.md`).

## Effects

- `scripts/release-notes.mjs`, `scripts/release-prepare.mjs`, `scripts/release-ci-reuse.mjs`, `scripts/release-observe.mjs`, `scripts/release-candidate.mjs`, `scripts/release-registry-evidence.mjs`, `scripts/release-image-state.mjs`, `scripts/release-preflight.mjs`, `scripts/release-safety.mjs`, `scripts/release-security.mjs`, `scripts/check-security.mjs`, `scripts/install-security-tools.mjs`, `scripts/ci-premerge.mjs`, `package.json`, and `.github/workflows/ci.yml`.
- `docs/cookbooks/release.md` ("Candidates Of v0.2.0", "Generated Records And Manifest", "Cadence Commands", and "Task Entry Index: Cut A Release"), `release-notes/README.md`, `.github/workflows/README.md`, and `scripts/README.md`.
- Replaces the `release/<tag>` branch preparation and duplicate branch-plus-`main` candidate build in step 1 and step 2 of "Candidates Of v0.2.0" (`docs/decisions/20261224-candidates_of_0_2_0_are_published.md`).

## Reasoning

Agreeing the release notes on `dev` before the candidate wave removes the late branch divergence that prevented `main` from fast-forwarding, while binding promotion, clearance, and tag publication to one proved `{ci.yml, golden-path.yml}` wave on `W` preserves every candidate, qualification, and security admission guarantee without rebuilding identical bytes on `main`.
