---
status: Accepted
id: prerelease_has_no_second_admission
date: "2026-12-25"
level: L1
decider: CLEAN-BASE-1222 SUPERVISOR 2a9b2532
ruling: "Answer of the SUPERVISOR to finding RP1 on 2026-12-24: one decider for each fact; what the tag workflow decides is not decided again before the tag"
discussion: "swe-canary/findings/RP1-release-gate-stale-train.md"
supersedes: none
---

# The tag workflow alone admits a candidate of v0.2.0

## Question

`release-publication-check.mjs` and `release-coordinate.mjs` refused every tag `v0.2.0-rc.N`: they knew only the prereleases of 0.1.x and asked for an earlier publication with the same inputs. The cookbook of prereleases told the person to run them before the tag. Do they learn the new tags, or does the prerelease part go?

## Options

- Add the tags of v0.2.0 to the check. Rejected. A candidate of v0.2.0 has no earlier publication to compare with, and the tag workflow already refuses what the rest of the check would refuse.
- A new small script for the facts that the workflow does not know. Rejected. Three facts are left, a person reads them in one look, and the authorization is no fact that a script can observe.
- Delete the prerelease part and say what the person checks. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P11 and D-P13.

## Choice

The tag workflow refuses a commit that is not in main, a missing or failed candidate run, a missing or stale list of security findings, and a version that exists with other bytes. A person checks by hand that no open issue blocks the release, that the publication is authorized for this exact tag, and that no GitHub Release exists for this tag.

The two scripts serve the direct stable path only and refuse every other tag. Their comparison with an earlier publication, the grants for 0.1.x prereleases and the second way to bind the issue review are deleted. `release-prepare.mjs` no longer compares with an earlier publication.

## Premises

- No other prerelease of a 0.x version is published. A prerelease of the 1.0 release cycle was never admitted by these scripts either; that cycle decides about its own check.

## Effects

- `scripts/release-publication-check.mjs`, `scripts/release-coordinate.mjs`, `scripts/release-prepare.mjs` (the option `--baseline-sha` is gone) and their cases in `tests/release-publication-check.test.mjs` and `tests/release-coordination.test.mjs`.
- `docs/cookbooks/release.md`: step 4 of "Candidates Of v0.2.0", "Publication Authorization", "Publish" and "Cadence Commands"; the section "Baseline Evidence Fields" is deleted. `scripts/README.md` and `tests/README.md` describe the stable path only.
- It replaces the point "Publication admission" in the choice of `docs/decisions/20261224-candidates_of_0_2_0_are_published.md`.

## Reasoning

A check that can never pass teaches people to go around it. The stable path keeps its complete check, because there the grant names one exact candidate and `latest` moves.
