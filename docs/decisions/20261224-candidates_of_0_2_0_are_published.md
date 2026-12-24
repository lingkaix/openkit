---
status: Accepted
id: candidates_of_0_2_0_are_published
date: "2026-12-24"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "SUP-RC6-PUBLISH-PRERELEASE-1224, from the engineer rulings ENG-PRERELEASE-1204, ENG-RC3-GOLDEN-1217, ENG-A1-PRODUCTION-1224 and ENG-RC-SECURITY-TRACK-1224: candidates of v0.2.0 are published as prereleases, and a production host takes only a published version"
discussion: "brief publish-rc6-1224"
supersedes: none
---

# A candidate of v0.2.0 is published as a prerelease for a new installation

## Question

Production hosts install only from a published GitHub Release and the GHCR images of its tag. A tag `v0.2.0-rc.N` started no workflow, because 0.x versions were to be published as stable versions only. How does a host get a candidate of v0.2.0, and which release checks hold for a version that has no compatible predecessor?

## Options

- Let the hosts wait for the stable v0.2.0. Rejected. The candidate has to be used on a real host before the engineer decides about the stable version.
- Build the images on the host or copy them there. Rejected. A host would run bytes that no release check has seen.
- Admit every 0.x prerelease again. Rejected. No other 0.x prerelease is needed now.
- Admit `v0.2.0-rc.N` only, on the existing prerelease way, and state for each check that cannot apply what holds instead. Chosen.
- Rehearse the changed publication way in the scratch repository first. Not chosen for this change. The publishing jobs themselves do not change. What changes is which tag reaches them, and main now runs the preflight, the native builds, the packaging and the qualification before the tag exists.

## Criteria

Engineering Doctrine D-P5, D-P11, D-P13 and D-P15; the section "Who Controls What".

## Choice

A tag `v0.2.0-rc.N` on a commit of `main` makes a GitHub Release that is marked as a prerelease, and GHCR images under its exact version. It moves neither `latest` nor an earlier publication. The stable v0.2.0 keeps its own path and its own engineer authorization.

These rules hold for such a candidate where the general rule cannot apply:

- **Compatibility.** There is no predecessor to compare with. The assessment is the one of a fresh installation, as for v0.2.0: it says that data is not carried over, and it may not name a predecessor, a recovery or a migration. The update of a running installation refuses this version.
- **Publication admission.** `release-publication-check.mjs` and `release-coordinate.mjs` ask for an earlier publication with unchanged inputs and refuse this case. They stay as they are. The person who sets the tag checks the other facts by hand, as the release cookbook lists them.
- **Security findings.** The check stays as it is: each critical or known-exploited finding needs its record, and a `not_affected` needs a reviewer who is not its author. For v0.2.0-rc.6, an internal test build, the engineer decided on 2026-12-24 that the publication does not wait for the engineer's acceptance (ENG-RC-SECURITY-TRACK-1224). The ruling names nobody who accepts instead. The engineer decides who accepts the findings of a later candidate and of the stable v0.2.0. Each record of rc.6 has one reason, names this ruling, says that the engineer did not read the entry, and ends with the next candidate or after 30 days, whichever comes first. Each candidate is scanned again. A finding with a fix upstream is upgraded, not renewed, and a known-exploited one is acted on at once.
- **Base images.** They stay on Debian 12. A scan on 2026-12-24 found no known-exploited advisory, and no critical one in a Debian package has a fix there. A newer build of the same base changed nothing. Debian 13 lowers the critical advisories of the App from 36 to 24 and of the Worker from 21 to 18, and it changes the major version of the system under the product and its tests, so it is work of its own. The App no longer installs the system SQLite library, which nothing in the image uses.

## Premises

- The publishing jobs start only after the finding admission, the native smoke and the qualification of the tag run succeeded.
- `v0.2.0-rc.5` was never tagged. Its notes input is removed, because a commit selects its release by the one unused input.

## Effects

- `scripts/lib/release-version.mjs`, `scripts/release-preflight.mjs`, `scripts/release-candidate.mjs` and `scripts/release-update-app.mjs`: `v0.2.0-rc.N` is a fresh-install release that the candidate selection admits.
- `.github/workflows/ci.yml`: the tag pattern, the channel case of the preflight, and the preflight on main for every selected release.
- `docs/cookbooks/release.md`: the current posture, the rule for production hosts and the section "Candidates Of v0.2.0"; `.github/workflows/README.md` and `tests/README.md` name the case.
- It replaces, for `v0.2.0-rc.N` only, the rule that 0.x versions are published directly as stable versions, and for this change the rule that a changed publication job is rehearsed in the scratch repository (`legacy:docs/specs/20260829-release_management.md`).
- `docs/toolchain.md` and `scripts/README.md`: how the findings of `v0.2.0-rc.6` are recorded. `docs/cookbooks/persistent-live-acceptance.md`, `docs/cookbooks/nanohost-real-use-host.md`, `CONTRIBUTING.md` and `skills/openkit-ops/references/nanocore-operations.en.md`: a1 is a production host, and its standing grant for automatic updates has ended.
- `scripts/release-publication-check.mjs`: the publication proof fetches the locked NanoHost crates before its offline build. The candidate jobs run on a bare runner, where the proof could never pass.
- `containers/app/Dockerfile`: the runtime stage without `libsqlite3-0`.
- `release-notes/v0.2.0-rc.6.md` and `release-notes/v0.2.0-rc.6.manifest.json` are the first use.

## Reasoning

The narrow admission keeps every check that protects a person who installs the version: exact bytes, provenance, reviewed findings, and an unchanged `latest`. The two checks that compare with an earlier version have nothing to compare with, so the rule says that openly instead of inventing a predecessor.
