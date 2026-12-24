---
status: Accepted
id: registry_record_has_one_producer
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 primary of finding RP1, 9967722a
ruling: "Review of finding RP1 by 28e5fe96 on 2026-12-24, point B2: the manual gate has no reader and goes away in its own commit"
discussion: "swe-canary/findings/RP1-release-gate-stale-train.md"
supersedes: none
---

# Only a complete candidate run writes the registry record

## Question

The manual CI gate `registry-admission` ran one job, `candidate-registry`, against an earlier candidate run and wrote a fresh registry record. Its only reader was the way in which `release-coordinate.mjs` bound a prerelease of 0.1.x to a separate registry run. That way is deleted. Does the gate stay?

## Options

- Keep the gate for a later use. Rejected. Nothing reads its record: the direct stable path reads the record of its complete candidate run.
- Delete the gate and the job. Rejected. Every candidate run needs the job and its artifact.
- Delete the gate and keep the job. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P11.

## Choice

`candidate-registry` runs only after all gates of its own run have passed, and it observes the images of that run. An expired registry record needs a new candidate run, or a new attempt of all jobs of the same run, which the grant must then name. It needed one already before this change, because the refreshed record had no reader.

## Premises

- The coordinator reads the registry record of the complete candidate run only.

## Effects

- `.github/workflows/ci.yml`: the gate choice `registry-admission` and the input `candidate_run` are gone, and the conditions of `test-image`, `nanohost-installer` and `candidate-registry` no longer name them.
- `scripts/release-registry-evidence.mjs`: the option `--candidate-run` is gone.
- `tests/release-workflow.test.mjs`, `tests/security-workflows.test.mjs` and `tests/release-registry-evidence.test.mjs`; `.github/workflows/README.md`, `docs/cookbooks/release.md` and `docs/cookbooks/testing-and-verification.md`.

## Reasoning

One producer for one record leaves no question which run it speaks about.
