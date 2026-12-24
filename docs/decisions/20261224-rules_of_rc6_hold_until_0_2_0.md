---
status: Accepted
id: rules_of_rc6_hold_until_0_2_0
date: "2026-12-24"
level: L2
decider: engineer
ruling: "ENG-RC-RULES-TO-FINAL-1224: the two rules that were given for rc6 hold for every release candidate of 0.2 before the final version; ENG-RC7-NOW-1224: the content of rc6 is published now as v0.2.0-rc.7"
discussion: "CLEAN-BASE-1222; unit publish-rc6-1224"
supersedes: none
---

# Two rules given for rc.6 hold for every candidate before v0.2.0

## Question

The engineer decided for v0.2.0-rc.6 that its publication does not wait for the acceptance of the security findings, and that coverage and the main-loop times are reference values. Do these decisions hold for the candidates after it? And which version carries the content of rc.6, whose tag started its workflow and published nothing?

## Options

- Ask again for each candidate. Rejected by the engineer. Each candidate is an internal test build of the same version.
- Let both decisions hold for every candidate before the final v0.2.0. Chosen.
- Let them hold for the final v0.2.0 too. Not decided. The final version keeps its own authorization.
- Move the tag `v0.2.0-rc.6` or run it again. Rejected. Its commit holds the workflow with the fault, and a published tag does not move.
- Publish the same content as v0.2.0-rc.7. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P13 and D-P15; the section "Who Controls What".

## Choice

For every release candidate of v0.2.0 before the final version:

- The publication does not wait for the engineer's acceptance of the security findings (first given as ENG-RC-SECURITY-TRACK-1224). Each candidate is still scanned, and each critical or known-exploited finding still has its entry with a reason and an expiry. The check stays as it is.
- Coverage and the main-loop times are reference values and not release conditions (first given as ENG-RC6-METRICS-REFERENCE-1224). They are recorded when they are measured.

The content of v0.2.0-rc.6 is published as v0.2.0-rc.7. The tag `v0.2.0-rc.6` stays where it is, without a release.

## Premises

- A candidate is a prerelease for a new installation, and `latest` does not move to it.
- Between the commits of rc.6 and rc.7 only release tools, tests and documents change.

## Effects

- `docs/cookbooks/release.md` (Candidates Of v0.2.0), `docs/toolchain.md` (release findings), `.github/workflows/README.md` (coverage) and `apps/nanocore/README.md` (latency job) state the rules without one version.
- The limit to rc6 in `docs/decisions/20261224-candidates_of_0_2_0_are_published.md`, `docs/decisions/20261224-rc6_ci_collects_no_coverage.md` and `docs/decisions/20261224-main_loop_numbers_are_a_reference_for_rc6.md` ends. The rest of these decisions stays.
- The statement in `docs/decisions/20261224-candidates_of_0_2_0_are_published.md` that the publishing jobs do not change was wrong. The tag of rc.6 published nothing, because GitHub skipped every publishing job after a job that does not run on a tag. `.github/workflows/ci.yml` now decides on the results of the jobs that each job needs, and a tag run without a verified release fails.
- `scripts/release-sbom.mjs`: the component list of the NanoHost archive finds the reviewed Gateway entry by its package address. The Gateway 0.1.10 lists a package of the same name itself, so a search by name found two and would have refused the Release after the images were public.
- `release-notes/v0.2.0-rc.7.md` and `release-notes/v0.2.0-rc.7.manifest.json` replace the inputs of rc.6, and the notes say why.

## Reasoning

A rule that names one version has to be asked for again at the next one, although nothing about the reason has changed. The limit is now the final version, where the reason ends.
