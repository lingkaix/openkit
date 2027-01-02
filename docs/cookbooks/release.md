# Release Cookbook

Use this cookbook to prepare, authorize, publish, verify, and record one OpenKit product release. Choose [Candidates Of v0.2.0](#candidates-of-v020) when cutting a `v0.2.0-rc.N` prerelease, [Direct Stable Path](#direct-stable-path) when cutting `v0.2.0` or a later 0.x stable release, and the 1.0-class prerelease and promotion sections only for a release cycle that promotes a published prerelease to stable.

This guide does not authorize a release. [Contract Evolution](../core/contract-evolution.md) (`A-EVO-18`–`A-EVO-29`), the [Retained Format Register](../core/retained-format-register.json) and [release-promotion.json](../core/release-promotion.json) define the release boundaries. Until `v0.2.0` final, accepted [Release Management](legacy:docs/specs/20260829-release_management.md) clauses still bind where no reviewed successor or engineer retirement exists. Read archived links at the `legacy-docs-20261205` tag. Decision records explain changes; they do not grant authority. See [repository rules](../../AGENTS.md) H-1, DM-8 and P-13.

## Current Release Posture

The next stable release is the direct stable `v0.2.0`. Before it, candidates are published as `v0.2.0-rc.N` prereleases under [Candidates Of v0.2.0](#candidates-of-v020). From `v0.2.0` onward in the 0.x line, stable releases follow [Direct Stable Path](#direct-stable-path), while prerelease-to-stable promotion (`release-promotion.yml`) stays reserved for 1.0-class release cycles. Each `v0.2.0-rc.N` candidate and `v0.2.0` requires a new installation on an empty Data Root. Storage changes land on `main` before the release. Apply any urgent stable fix as the next new stable patch.

A production host takes a version only from the published GitHub Release and the GHCR images of its exact tag. Nothing is built or tested on such a host.

The repository is public, and only `worker-common` is required to be anonymously public in GHCR. Visibility changes need separate authorization.

### Stable Promotion Notes

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Use this procedure only for a release cycle that promotes a published prerelease under `.github/workflows/release-promotion.yml` and [release-promotion.json](../core/release-promotion.json). Select the reviewed notes from the prerelease being promoted and retain its unresolved items and accepted limitations without implying they are closed. Verify exact source, image and asset identity. The reserved engineer gate (`OPENKIT_STABLE_PROMOTION=<stable-tag>@<source-commit-sha>`) covers the resulting stable notes and publication.

## Frozen Storage Release

For the `v0.2.0` fresh-root cutover, follow [Storage Cutover](../core/contract-evolution.md#storage-cutover) (`A-EVO-26`–`A-EVO-29`), [Retained Format Register](../core/retained-format-register.json), [v0.2.0 Storage Reinstall](persistent-live-acceptance.md#v020-storage-reinstall), and the candidate admission checks in `scripts/release-preflight.mjs` and `scripts/release-direct.mjs`. Storage changes land on `main` with green CI. A host leaves its installed build through a new installation of a published version on an empty Data Root.

Before tag admission, retain two separate, independently reviewed reports on the exact publishing commit C. Apply the [v0.2.0 cutover checks](legacy:docs/specs/20260829-release_management.md#v020-storage-cutover). Preflight checks the reported commit, success and evidence digest, not the observations behind them.

- `storageSchema`: Apply the actual Core data definition language (DDL) statements to an empty database. Check the exact 24 application tables, constraints and index predicates in the archived criterion. Exclude only SQLite and Drizzle metadata. Compare the owner partition with the [Server database allowlist](legacy:docs/specs/20260703-storage_layout_record_ownership.md#server-database-allowlist). If the candidate inventory differs, refer the discrepancy to the storage owner before claiming a pass. Do not substitute a new count.
- `storageDegraded`: Stop an initialized disposable deployment and remove all nonkernel SQLite files and sidecars. Verify sign-in, Audit append and read, unchanged held work and outstanding input, typed degraded responses, no unsafe effects and no recreation of empty stores. Verify one successful authorized repair call with a stub Provider. Repeat with a corrupt, full or migration-failed owner. Show that independent owners continue while the kernel can commit.

Complete the remaining cutover checks, including the supporting tables, removal of old lookups, exact queue reconstruction after restart, held dispatch on missing payloads, deletion of queue text, baseline mismatch in both directions and refusal of a predecessor image with a new root. Before first reinstall, retain both reports, the NanoHost nonce file, transcript and release proof with read-back after restart or a lost acknowledgement, the real development Agents API and disposable E2B mock shape probes on the candidate pins, stale-authority restore refusal, current-authority restore and MOVE results, and a paired rollback rehearsal. Verify exact release provenance, image and archive digests. Record the fresh-root requirement and affected deployment scope (`dev`, `a1`, `a2`), keep the security trigger disabled and unfinished channel routes unavailable at cutover, and preserve and verify the designated protected deployment accounts through public surfaces without recording personal account identifiers or secrets in the repository (`A-EVO-23`). The in-platform helper refuses the `0.1.x` to `v0.2.0` transition (`A-EVO-27`).

Use the cold-archive and reinstall steps in the [serial host procedure](persistent-live-acceptance.md#v020-storage-reinstall). Keep the predecessor cold archive and image together for rollback (`A-EVO-28`) and keep production intake closed until `dev`, `a1` and `a2` all pass. Subsequent kernel journal changes require engineer sign-off. After cutover, a service-only change uses the normal in-platform update path under the existing deployment eligibility and recovery checks when every shipped journal is unchanged, including nested service and extension journals. A v0.2.0-rc.8 deployment requires a fresh Data Root installation; see [From RC8 to RC9](../../skills/openkit-ops/references/nanocore-operations.en.md#from-rc8-to-rc9). Verify normal readiness, configured NanoHost, and current credentials.

## Release Bundle

One lowercase semantic-version tag identifies the complete product bundle:

- every `release: true` image in `containers/images.json`,
- `openkit-ops-skill-<tag>.tar.gz`, containing `LICENSE`, the complete operations Skill tree with its generated administrator executable, and `release-identity.json` for the exact archived source commit and tag,
- `openkit-nanohost-<tag>-linux-amd64.tar.gz` and `openkit-nanohost-<tag>-linux-arm64.tar.gz`, each containing the verified NanoHost binary, pin-bound Gateway, service unit, installer, bundled capability profile, generated profile/provenance metadata, checksums, and licenses,
- eight SBOM attachments, one per release image platform and NanoHost archive,
- `SHA256SUMS` for the three portable archives, the eight SBOM attachments and `openkit-release-<tag>.json`; the manifest itself lists the eleven archive and SBOM checksums.
- one GitHub Release with image digests and gate evidence.

Private workspace packages are not npm release assets, and their `package.json` versions do not follow the product tag.

`test-env`, the internal dogfood image, and GitHub-generated source archives are not controlled product release assets.

## Candidates Of v0.2.0

`v0.2.0-rc.N` is the only prerelease of a 0.x version that this repository publishes ([candidates of v0.2.0](../decisions/20261224-candidates_of_0_2_0_are_published.md)). It becomes a GitHub Release marked as a prerelease, with GHCR images under its exact version (`<tag>`, `<version>`, `sha-<12-hex>`). It never creates or moves `latest` on GitHub or in GHCR, and grants nothing for the stable `v0.2.0`, which keeps [Direct Stable Path](#direct-stable-path).

1. Ensure `origin/main` is an ancestor of `dev` (after the one-time history join onto `dev`, verify `git merge-base --is-ancestor origin/main HEAD`), then draft and agree `release-notes/<tag>.manifest.json` and three-section `release-notes/<tag>.md` (`## Changes since the previous candidate`, `## Upgrade`, `## Known issues`) on `dev` with `pnpm release:prepare -- --tag <tag> --previous-tag <previous-tag>` before the candidate wave runs ([dev wave candidate promotion](../decisions/20270102-dev_wave_candidate_promotion.md)). Do not create a `release/<tag>` branch, and remove any unresolved `[DRAFT:` markers before committing. Keep only one unused notes input in the tree: `pnpm release:prepare` refuses any existing target or untagged draft in `release-notes/`. Do not put `[skip ci]` or any other CI skip marker in the commit subject or message of the tagged publication subject, because GitHub Actions suppresses push and tag workflows on commits that carry skip markers. The compatibility assessment is a fresh installation: `migrationFree` and `retainedDataCompatible` are `false`, `configurationCompatible` is its evidenced boolean, and `previousAppImageId`, `recovery`, and `forwardMigration` are omitted.
2. Run the pinned candidate wave on `dev` at commit `W`: dispatch `.github/workflows/ci.yml` on `dev` with `gate=release-gate` or `gate=full` and `candidate_tag=<tag>` if needed, and dispatch `.github/workflows/golden-path.yml` on `dev` with `images=build`. Require both complete runs on exact `W` to succeed in their latest attempts, including native amd64 and arm64 `Build the App and real Worker image` and `Build the native NanoHost` steps in `golden-path.yml`. There is no standalone registry gate. On `dev`, `ci.yml` proves `release-preflight --candidate` (including `origin/main` ancestry), native NanoHost builds, packaging, and fresh-host qualification, builds and smokes the candidate Worker and App images, assembles their candidate indexes and CycloneDX SBOMs, runs `image-security-diagnostic`, and uploads `registry-admission-<attempt>` from `candidate-registry` ([registry record producer](../decisions/20261225-registry_record_has_one_producer.md)). If `release-notes/<tag>.md` requires a prose-only correction after `W`, commit only that `.md` change on `dev`; the first candidate dispatch on the new SHA reuses the eight unchanged test jobs from `W` while re-running static repository checks, preflight, and candidate packaging, preserving original execution provenance.

   Fast-forward `main` to the proved `dev` wave `W` with `node scripts/ci-premerge.mjs --repository <owner/repository> --branch dev --tag <tag> --run <ci-run-id> --golden-run <golden-run-id> --merge`, which verifies that `origin/main` is still an ancestor of `W` and that the candidate `ci.yml` and build-mode `golden-path.yml` runs on `W` remain valid before updating `main`. On the resulting `main` push at `W`, the eight test jobs reuse exact-SHA execution from `W` and `candidate-plan` marks `already_admitted=true` so candidate images, packaging, and `candidate-registry` are not rebuilt a second time.
3. Run `pnpm release:clear -- --repository <owner/repository> --tag <tag> --sha <W> --run-id <ci-run-id> --golden-run-id <golden-run-id> --output <private-clearance.json>` against the named `ci.yml` and build-mode `golden-path.yml` runs on `W`. It verifies that exact named candidate run and attempt (deriving publication inputs and the release image catalog from `W`, checking non-expired `registry-admission-<attempt>`, App-to-Worker binding, and live GHCR indexes), verifies the paired build-mode `golden-path.yml` attempt on `W`, shares one CISA KEV snapshot across `scripts/check-security.mjs --release` and six-platform `scripts/release-security.mjs` image admission, reconfirms both attempts after the scans, and prints the exact grant string `<tag>@<W>:<ci-run-id>:<ci-attempt>:golden:<golden-run-id>:<golden-attempt>`. If the latest attempt did not succeed, do not fall back to an earlier attempt. If the record expires, use a new complete run or rerun all jobs of the same run. The grant decides which candidate run and attempt the tag publishes; if the named run or attempt changes, repeat the checks and reviews with its own evidence and obtain a new grant for that named candidate.

   Write one record for each critical or known-exploited finding of the images and of the source. A record that says `not_affected` needs a reviewer who is not its author. For every release candidate before the final `v0.2.0`, the engineer decided on 2026-12-24 that publication does not wait for the engineer's acceptance ([rules of candidates before v0.2.0](../decisions/20261224-rules_of_rc6_hold_until_0_2_0.md)). Each entry is recorded with its reason and its expiry and is tracked. The check knows such an entry only as `accepted` with the decider role `engineer`, so its reason names this ruling and says that the engineer did not read the entry. The engineer decides who accepts the findings of the stable `v0.2.0`. An entry ends with the next candidate or after 30 days, whichever comes first, and each candidate is scanned again. When a fixed version exists upstream, take it instead of renewing the record. Act on a known-exploited finding at once. Check the complete register against the source and selected digests with `pnpm release:clear` before the coordinator sets the repository secret `OPENKIT_SECURITY_FINDINGS`. The `--diagnostic --candidate` scan emits no admitted digest. Run `pnpm release:clear` against the same wave again shortly before the tag.
4. Right before tagging, confirm the proved candidate wave (`ci.yml` plus build-mode `golden-path.yml`) on `W`, fast-forward containment on `main`, the current clearance in step 3, and the absence of a skip marker, then set the repository variable `OPENKIT_STABLE_RELEASE` to the exact grant string `<tag>@<W>:<ci-run-id>:<ci-attempt>:golden:<golden-run-id>:<golden-attempt>` printed by `pnpm release:clear`. The workflow parses `OPENKIT_STABLE_RELEASE` once in `release-preflight` and rejects a missing or mismatched grant, a commit outside `main`, a missing, failed, or rerun candidate or Golden attempt, a missing or stale security list, and any image version already in GHCR with different bytes. Check and record these three facts by hand ([prerelease admission](../decisions/20261225-prerelease_has_no_second_admission.md)):

   - No open issue blocks publication. Check `release-blocker` and `P0` and read every open issue created since the last candidate, including unlabeled issues.
   - No GitHub Release exists for the tag. An existing Release does not stop image tagging and verification.
   - After all required steps, evidence checks, security checks, manual checks and independent reviews, SUPERVISOR explicitly authorized publication of this exact tag and commit with the selected evidence. The [engineer reservations](#publication-authorization) still apply.
5. Set the tag on the reviewed commit contained in `main` and push it. All admissions, `release-preflight`, native NanoHost builds, packaging and fresh-host qualification, native App smoke, security finding admission, and provenance attestation finish before the first image gets its version tag. A failure before that point leaves nothing published. A fault of the source needs a new commit and the next `N`; never move a tag.
6. Follow [Verify And Close](#verify-and-close), and check that `latest` still names the earlier stable release on GitHub and in GHCR. Post-publication Worker qualification binds to this exact candidate commit's frozen `docs/cookbooks/release.md` blob (`tests/support/release-round/live.mjs`). A host installs only after verified publication.

## Direct Stable Path

`.github/workflows/ci.yml`, `scripts/release-direct.mjs`, `scripts/release-preflight.mjs`, `scripts/release-coordinate.mjs`, `scripts/release-publication-check.mjs`, and [Storage Cutover](../core/contract-evolution.md#storage-cutover) enforce this path from `v0.2.0` onward.

### Prepare The Release

Fetch `main` and match its current head to its exact successful complete CI batch. Record the head as P, the green run and the P cut time. Commit the reviewed stable notes and compatibility assessment in publishing commit C (without `[skip ci]` on the commit subject). Record P, C, the reviewed P-to-C diff, the intended tag, controlled asset set, visibility and known-defect dispositions. Land an ordinary notes-only C through the release-subject guard. That preparation needs no separate pre-merge gate. Give every fix its issue and close the issue when the fix lands.

### Candidate CI

Use the complete `main`-push gate on C, or select `release-gate` or `full` on `main` at C. Each selection runs complete L0–L5 including L4 Web e2e, source and deterministic assertion preflight, native construction and exact-digest smoke, portable packaging, the full fresh-host NanoHost matrix, source and image security, registry admission, and the publication and attestation dry-run. Local preflight, packaging and smoke serve diagnosis. Keep the successful run and attempt. C is the binding for the manifest, candidate indexes and stable tag.

Commit `release-notes/<tag>.md` and `release-notes/<tag>.manifest.json` in C. Native jobs push by digest and assemble an index under a candidate-only reference. Qualify each exact portable archive using the pin-derived Gateway and source-license inputs in the [scripts guide](../../scripts/README.md#release). Fresh-host qualification retains the archive, profile and machine bindings, the hard host verdict and the resource recommendation. A `cannot-check` or `requirements-unmet` result refuses qualification. The contained verifier retains its host-check exemption. The host check and staging installer use Python 3.8 or later at `/usr/bin/python3`.

For `v0.2.0`, retain the two exact-C reports and observations in [Frozen Storage Release](#frozen-storage-release) and the reviewed fresh-install assessment before tagging. `scripts/release-preflight.mjs` and `scripts/release-direct.mjs` check the assessment and its binding to the candidate. The assessment omits `previousAppImageId` and does not name a recovery value.

### Publication-Path Proof Before Tagging

Inventory the exact source and six platform digests after registry admission. The release coordinator checks the scoped register, sets `OPENKIT_SECURITY_FINDINGS` as a secret in the protected candidate environment and approves its waiting job. Retain its successful exact-C run, attempt and read-only registry observation.

Configure the `candidate-release-security` environment with required release-coordinator review and restrict deployments to `main`. Set the checked `OPENKIT_SECURITY_FINDINGS` secret in that environment. Its JSON export accepts the existing compressed transport and has `schemaVersion: 1`, `scope`, `validUntil`, `register`, and `qualification`. The scope contains `repository`, `tag`, `sha`, `runId`, `attempt`, and `images`. Each image contains `id`, its index `digest`, and `platforms` with the exact platform and digest. Print the exact scope from the candidate run's registry-admission artifact with `node scripts/release-direct.mjs scope <registry-admission.json>`. Set `validUntil` to a UTC time within eight hours. The published proof expires sooner if an admitted finding's review expires first. The nested register retains its existing schema.

The release coordinator reads the owners' reports before approval and records `workerReadiness` in `qualification`. Confirm that the Worker report covers the selected candidate build and digests. Each report entry records its observed `sourceCommit`, `conclusion: success` and `evidenceSha256` over the original report bytes as lowercase hex. For `v0.2.0`, also record the independently reviewed [storage observations](#frozen-storage-release) in `storageSchema` and `storageDegraded` on C. Record the SHA-256 of the canonical reviewed assessment JSON in `qualification.assessmentSha256`. Use `sha(canonical(facts))` from `scripts/release-safety.mjs` over the parsed `release-notes/v0.2.0.manifest.json` on C. Do not record a `pairedRestore` report. Retain the original reports privately. The candidate proof carries only the qualification results and evidence digests. A missing or failed result, a different source, or an assessment digest that differs from the reviewed assessment refuses admission.

Obtain the engineer’s exact authorization for the stable tag, C and candidate attempt, and confirm unused immutable identities or the permitted retry. Keep both complete issue observations privately. Compare each against the same reviewed decision projection. Ignore unrelated label and comment timestamp changes. Refuse missing pages, new applicable blockers and changed reviewed dispositions. Rerun offline admission with the current evidence just before tagging.

Push the authorized tag on C. The tag refuses missing or stale candidate evidence and has no fallback or fresh L0–L3 runs. It checks identity and authority, signs under the stable tag, publishes the immutable candidate payload, then verifies exact signatures, attachments and all Latest aliases through independent readback. Preserve an existing publication. A permitted retry uses the original C, current candidate proof and matching immutable identities.

### Direct Stable Admission Commands

For `v0.2.0`, draft `release-notes/v0.2.0.manifest.json` and `release-notes/v0.2.0.md` with `pnpm release:prepare -- --tag v0.2.0 --previous-tag <previous-tag>`, or author the reviewed notes and forward-migration manifest directly for later direct stable tags, and capture the private issue backlog snapshot for triage review with `node scripts/release-coordinate.mjs --repository <owner/repository> --observe-issues <new-private-snapshot.json>`.

The direct stable coordinator reads registry evidence through repository access only. Use the registry record from the complete `main` run and attempt named in the engineer's grant. The reviewed admission window must cover the CI registry inspection interval. Missing, expired, conflicting or stale evidence refuses admission. Downloading it again does not refresh it. If it expires, obtain a new complete candidate run or a new attempt of all jobs and bind the grant to that run and attempt.

Use the same existing admission input fields for exact C, review, asset set, publication fingerprint, time window, flags and triage. Set `grant.exactGrant` and the repository variable `OPENKIT_STABLE_RELEASE` to the approved `<tag>@<sha>:<run-id>:<attempt>`. The grant's `publicationInputs` and the evidence's `publicationInputs` are the exact C fingerprint. Use `true` for `flags.githubLatest` and `flags.ghcrLatest`, and `false` for `flags.prerelease`.

Calculate `triage.decisionSha256` with `node scripts/release-coordinate.mjs --input <private-admission.json> --issue-review-hash <private-snapshot.json>` after reviewing applicability and disposition. Run `node scripts/release-coordinate.mjs --input <private-admission.json> --output <new-private-directory>` to check eligibility. The checker reads the configured grant through the repository Variables API. The admission reader needs Variables read access. [GitHub Actions variables](https://docs.github.com/en/rest/actions/variables#get-a-repository-variable) The authorized `--publish` invocation repeats the complete check before pushing the tag and retains its fresh issue snapshot. Supply a read-only `GH_TOKEN` for local predecessor observation where anonymous GitHub quota is unavailable. The predecessor reader uses that token only for the production repository's GitHub API.

### Rollout And Closeout

Follow the rule for production hosts under [Current Release Posture](#current-release-posture). Install the verified published release on `a1` first. Run the golden path and exercise real use. Then deploy to `dev`. Deploy to `a2` after `a1` passes and `dev` is complete. The `v0.2.0` storage reset alone proceeds `dev` → `a1` → `a2` so its first fresh-root boot occurs on `dev`. At each host’s cutover, stop writers and fence attempts before verifying the actually running predecessor and its matching cold archive. Follow the [serial reinstall procedure](persistent-live-acceptance.md#v020-storage-reinstall). A failed host check stops the dependent rollout. An S1 on `a1` holds `a2` and starts an immediate stable patch.

Record the golden path, affected stories and Worker results against the verified published stable build. Include the stable tag, C, exact digest, host attribution, scope, verdict, classification, evidence alias and digest. Use the [catalog’s actor and judge rules](../../tests/stories/README.md) and the [Worker case procedures](#codex-pi-and-opencode-v2). Carry-forward includes the public receipt and retained-data checks. The `v0.2.0` reset uses its separate authorization and host evidence.

### Direct Stable Timing

Measure elapsed wall time and active agent-hours separately from the recorded P cut to stable publication. Record candidate start on C, inventory completion, release-coordinator approval, candidate completion, tag push, independent verification, and host acceptance separately.

### Release Gate Ablation

| Check | Failure prevented | Direct stable path |
| --- | --- | --- |
| Green main batch, reviewed exact source, complete candidate CI and native smoke | Untested source or missing platform shipped | Keep |
| Exact source and image inventory with release-coordinator secret check | Stale, missing or wrongly scoped security decisions | Keep once for the candidate |
| Complete fresh issue observation and reviewed dispositions | An in-scope blocker or material disposition change slips through | Keep and compare decision fields |
| Source preflight, predecessor evidence, asset assembly and native qualification | Invalid retention claim, wrong host build or incomplete bundle | Keep |
| Exact-C owner qualification | Untested storage cutover or unsupported Worker readiness claim | Keep the exact-C qualification for v0.2.0, with no paired restore |
| Read-only registry admission; live immutable digest and alias checks | Collision, partial identity or incorrect Latest | Keep |
| Publication dry-run and subject validation | Candidate inputs fail only after the tag is pushed | Keep in exact candidate gate |
| Tag signing, independent asset download, checksum and alias readback | Incorrect or incomplete published bytes or provenance | Keep |
| Scratch publication and repeated inventory on different coordinates | Changes to the publication path fail at the production tag | Remove from 0.x after the candidate proof covers these inputs |
| RC-to-stable promotion | Stable bytes differ from the qualified prerelease | Remove from 0.x. The stable tag publishes exact candidate bytes directly |
| a1, dev and a2 deployment observations, with verified recovery where required | Bad stable build reaches production or leaves no recoverable predecessor | Keep |

## Scheduling Worker Qualification

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Run the three runtime groups concurrently within the runtime owner's admitted capacity. Keep A to D sequential in each group's fresh Thread. Run all twelve cases after each deployment update; concurrency preserves twelve submitted Turns per release and changes no Provider-consumption budget. While DeepSeek stays disabled, check that a DeepSeek Worker selection is refused before any effect. Use the explicit target parameter in the [maintained kit](../../tests/README.md#release-round-acceptance-instrument). Worker-only qualification has no browser prerequisite. Retain every non-pass or unknown effect without automatic retry, and record actual stage start and end timestamps in the compact release record. L6 actor and judge rules remain separate.

## Post-Tag Catalog Stories

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

After the tag, run catalog stories under [Stories](../../tests/stories/README.md) and [Persistent Live Acceptance](persistent-live-acceptance.md). The catalog stories are not a pre-tag gate, and a story run on an unpublished candidate is not release evidence. A release cycle groups the prereleases of the version being promoted. Every catalog story, including stories 1 and 2, must pass for the cycle. Each prerelease need not run every story. Run the affected story when installation, update behavior or operator guidance changes. Run story 1 on the dedicated development machine from the public repository and published release assets. Keep any development checkout out of the Actor's installation flow. Use no disposable VM, and retain the installation as this machine's OpenKit deployment. Story 2 starts on the persistent deployment that carries an earlier published release's real data. To qualify a stable promotion, start from the previous stable release, restored from a verified cold backup if needed, or from the previous prerelease before the first stable release. Any authorized reset or fresh-root reinstall follows [Retained Data Continuity](../core/contract-evolution.md#retained-data-continuity) (`A-EVO-18`, `A-EVO-22`–`A-EVO-28`) and [v0.2.0 Storage Reinstall](persistent-live-acceptance.md#v020-storage-reinstall): public release notes disclose the data limit, startup never resets automatically, and designated protected deployment accounts stay registered and verified through public surfaces without recording personal account identifiers or secrets in the repository. Use [Stories](../../tests/stories/README.md#a-run) for individual verdicts and run consistency. For release-cycle credit, apply [Record And Classify](#record-and-classify).

Declare a read-only GitHub issue with an independently checkable title and state, a separate small issue authorized for an acceptance branch and pull request, and attempt-owned Workspace, Thread, filename, and marker inputs. Vary only equivalent fixtures or attempt-owned names. Do not reuse unrelated user work or broaden credentials to repair a prerequisite. Story selection authorizes no live deployment, Provider consumption, GitHub write, or approval. Obtain the existing effect-specific authority before execution.

Use public reads for the deciding product results and retain the returned ids and coverage. A terminal Turn alone does not prove its promised output. Inspect complete required Items, Artifacts, capability-call evidence, and Pending Requests. Note pagination and missing evidence. Use operator evidence for deployment byte identity and diagnostics only. Do not turn a private database write or a host write into a product success result. Installation qualification, destructive recovery, and NanoHost containment remain separate proofs under their owners.

## Worker Qualification

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Run the matrix below on the authorized staging deployment of the published build. This post-publication qualification has its own evidence. Record the published release identity and, for each case, the App, Web, NanoHost, and Worker artifact identities, retained component attribution, protected configuration identities without secret values, and the approved deployment target. `tests/support/release-round/live.mjs` verifies that `git rev-parse <candidateCommit>:docs/cookbooks/release.md` matches the round parameter `checklistBlob`, binding each live qualification run to the candidate commit's frozen checklist. Apply [Record And Classify](#record-and-classify) to each case. A qualification pass counts only for the published prerelease on which it ran, not for another build or architecture. Retain this evidence in the release record before the dependent rollout or, for 1.0-class cycles, before stable promotion.

### Codex, Pi And OpenCode V2

Execute every row below separately for each of Codex, Pi and OpenCode V2 using its configured real Worker path. That is four scenarios per runtime, twelve cases in all, not permission to substitute one runtime's pass for another's. Use a fresh Workspace-visible Thread for each runtime, retain its selected Agent and model/configuration identity, and execute sequential Turns on that same Thread after the preceding Turn is terminal. Accepted external behaviour retains its own classification under the release owner rather than becoming a fabricated successful output. While DeepSeek stays disabled, a DeepSeek Worker selection is refused before any effect. Re-admit DeepSeek only after an upstream `@deepseek-ai/dsh` release meets the criteria in [#868](https://github.com/lingkaix/openkit/issues/868).

| Scenario for each runtime | Expected observable outcome | Public record that proves it |
| --- | --- | --- |
| Plain reply | A benign prompt asks for one attempt-specific public synthetic sentence without quotation marks. The exact reply and terminal success are required; wrong, stale, empty, and refusal replies remain non-pass. | The exact Turn read and its completed assistant-message Item on the named Thread. |
| GitHub issue read through Gateway MCP | The Worker reads the designated issue through the Gateway-mediated GitHub MCP and reports its independently checked title and state without modifying GitHub. | The Turn and reply Item, completed GitHub read tool/capability-call evidence, and the GitHub issue's public read record. |
| Workspace file write | Ask the Worker to write the declared marker to an attempt-owned file in its authorized writable output root, read it back, submit the finished file with `work_artifact_submit` using the declared filename as its title, and report the matching filename and contents. | The exact terminal Turn, completed assistant Item, completed same-Turn `artifact-reference` Item for the submitted Artifact, and `artifact.read` of the submitted Artifact id. The Artifact's `turn-output` origin must identify that Turn, its title must match the declared filename, its exact UTF-8 `content.body` bytes must match the declared marker, and recomputing their digest must verify `contentDigest`; neither SSH nor the assistant's assertion is file proof. |
| Follow-up Turn on the same Thread | Ask a new Turn to read the earlier file again, submit it with `work_artifact_submit` using the same declared filename as its title and a new submission request id, and report the same filename and contents. The preceding Thread history remains readable. | The same Thread id, distinct terminal Turn ids, retained earlier Items and the requested follow-up assistant output prove conversation continuity. The follow-up Turn's completed same-Turn `artifact-reference` Item for its own submitted Artifact and `artifact.read` of its own submitted Artifact id prove file content: the `turn-output` origin must identify the follow-up Turn, the title must match the earlier filename, the exact UTF-8 `content.body` bytes must match the earlier Artifact and declared marker, and recomputing their digest must verify `contentDigest` and match the earlier Artifact's digest. An assistant assertion alone is not file-content proof. |

Worker-produced public file evidence uses synchronous `work_artifact_submit` on the built-in work MCP supply under [Communication](../core/communication.md#artifact-plane) and [Mediation](../core/mediation.md#capability-mediation-boundary). Finish writing before submission; the path must be a canonical absolute POSIX strict child of exactly one admitted output root with `registerAsArtifacts=true` and `retention=sync-on-turn-end`. Use the existing Artifact kind `file` and media type `text/plain` for the declared marker. [Protocol](../core/protocol.md#artifact-semantics) (`A-PRT-81`) binds the returned Artifact id to the producing Turn and submission request, with exact captured bytes and digest publicly readable through `artifact.read`. Artifact reads expose a title rather than a separate filename field; using the declared filename as the submission title makes the filename comparison explicit without claiming a public filesystem-path attestation. A follow-up Turn submits the same path under its own new request; the earlier Artifact remains immutable. The proof is the verified exported copy captured during each call, not a filesystem snapshot or an assistant assertion. Keep all six file cases in Worker qualification. Do not substitute operator import, an assistant-reported marker, a test-authored declaration, or an invented submission procedure.

## Record And Classify

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Use the compact release record generated by `scripts/release-record.mjs` and the [maintained round kit](../../tests/README.md#release-round-acceptance-instrument) (`tests/support/release-round.mjs`, [Persistent Live Acceptance](persistent-live-acceptance.md#maintained-round-kit)): one release-level header (tag, asset set, publication authorization, published prerelease identity, candidate CI proof, visibility, and known-defect dispositions), one row per catalog story, and one row per Worker-qualification case (subject, published identity, deployment digests, time window, verdict, classification, and private evidence alias and digest).

Apply the release rules for [catalog stories](legacy:docs/specs/20260829-release_management.md#catalog-stories) and [Worker qualification](legacy:docs/specs/20260829-release_management.md#worker-qualification) to the retained runs.

- For each story, the latest product verdict in the release cycle decides. A later confirmed product defect, even a known one, cancels an earlier pass of that story in the cycle until the story passes on a later prerelease. A story that has not met its run-consistency rule supplies no stable-promotion evidence.
- A confirmed product defect in a story or Worker case, known or new, means the prerelease did not pass. Fix it in the next prerelease. A rerun on the same prerelease cannot clear the defect.
- An environment or tool failure, an inconclusive result or accepted external behaviour proves nothing about the product and cancels no pass. The operator may run that story or Worker case again on the same prerelease. Retain every run. Runs on the same prerelease count toward story consistency.

Codes: `P` pass, `K` known defect, `E` accepted external, `N` new defect, `T` environment or tool failure, `I` inconclusive. A known defect must link to a record that predates the run and never waives another owner's required pass, an unresolved release blocker, or a reserved engineer decision. Unknown causation cannot be classified as accepted external behaviour. The kit regenerates verdicts from retained product records. Independently check each non-pass row and each row it cannot decide. A pass row needs no additional narrative review. Preserve story-owned independent proof, including the actor's deciding recomputation and any L6 judge. Stop a prerelease when the stories run on it and its qualification cases have the evidence required for the release, together with every other release obligation. Before a 1.0-class stable promotion, every catalog story has its pass for the release cycle (with story 2 and Worker qualification passed on the promoted prerelease), together with every other release obligation.

Keep complete evidence privately, including every story's declared input, runtime and model, Workspace, Thread, and Turn ids, expected and observed outcomes, public records, full required read coverage, classification, and defect linkage, plus the deployment receipt and attribution. The public record uses neutral evidence aliases and digests. It never contains a host name, a private path, a Thread id, or a transcript. Use the public `tests/support/release-round.mjs` runner through its one entry point and subcommands, documented with its parameter fields in the [tests guide](../../tests/README.md). The runner does not build an image or replace a container. The runner keeps parameters, the evidence directory, story-owned browser preflight with `prepare --purpose browser-story`, actor provisioning, evidence collection, summarize, cleanup, and the Worker qualification groups. Supply a private parameter file containing every deployment-specific value and no secret value, kept outside the repository or under ignored `temp/`. Use only synthetic placeholders in examples. Create one new private evidence directory per run and never reuse it. Pin the runner's commit and digest, the candidate-bound checklist blob (`docs/cookbooks/release.md`), and the parameter-file digest. Its summarize mode regenerates verdicts and the compact row from retained evidence without a product effect. Do not copy or literally edit per-run scripts. The stage manager never retries, repairs, or approves on the actor's behalf. An approval in a story is the actor's user action through a public surface. Retain failed and incomplete runs and previous outcomes. A later run does not erase them.

Privately retain the run-window HTTP 502 and connection-reset counts, with explicit zeroes only where covered. Keep client-visible occurrences and available proxy and App coverage separate. Correlate overlapping observations. Do not double-count log lines. Retain timestamp, route, safe cause, and request correlation when available. Missing coverage is unavailable, not zero. Keep Worker failure counts by runtime for each Worker-bearing catalog story and for each qualification case, counted by distinct Turn, with each published failure code and cause verbatim after redaction, associated product records, and classification. A failed Turn with no published cause has unavailable cause evidence. Do not infer a Provider failure. Retain known defect records that predate the run, new defects, accepted-external boundary evidence, environment and tool failures, missing observations, cleanup outcomes, and unresolved blockers with the private evidence.

A telemetry file in an L6 evidence bundle is diagnostic. Its absence is recorded separately from public product outcomes. A 502, a reset, or a Worker failure requires attribution and is not automatic permission to classify it as external. Missing required product evidence makes the run inconclusive. The release owner decides readiness. The bounded publication grant remains separate from deployment and Provider-workload authority.

## Publication Authorization

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Local preparation, a green gate, a release branch, or an existing tag name does not authorize publication.

A candidate of `v0.2.0` (`v0.2.0-rc.N`) follows step 4 of [Candidates Of v0.2.0](#candidates-of-v020) and [prerelease admission](../decisions/20261225-prerelease_has_no_second_admission.md): publication requires an explicit SUPERVISOR grant for the exact tag and commit after all required steps, candidate evidence, security finding entries, manual checks, and independent reviews have completed. No script admits a prerelease: `scripts/release-coordinate.mjs` and `scripts/release-publication-check.mjs` serve the direct stable path only. Direct stable publication (`OPENKIT_STABLE_RELEASE`), 1.0-class stable promotion (`OPENKIT_STABLE_PROMOTION` under [release-promotion.json](../core/release-promotion.json) and `.github/workflows/release-promotion.yml`), repository or package visibility changes, credential expansion, destructive recovery, and strict-risk exceptions remain engineer-reserved.

## Publish

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

After applicable publication authorization (SUPERVISOR grant for `v0.2.0-rc.N` prereleases; engineer authorization for stable releases):

```bash
git tag "${OPENKIT_RELEASE_TAG}"
git push origin "${OPENKIT_RELEASE_TAG}"
```

The tag push is the only publication trigger. The tagged commit must be contained in `main` and carry no `[skip ci]` marker in its commit subject. Prerelease tags (`v0.2.0-rc.N` and 1.0-class prereleases) and direct stable tags (`v0.2.0` and later 0.x stable tags) run `.github/workflows/ci.yml`; 1.0-class stable promotion tags and bounded synthetic rehearsal tags run `.github/workflows/release-promotion.yml` ([release-promotion.json](../core/release-promotion.json)). Production stable publication requires exact engineer authorization (`OPENKIT_STABLE_RELEASE` for direct stable, or `OPENKIT_STABLE_PROMOTION` for 1.0-class promotion).

For a prerelease tag, `.github/workflows/ci.yml` then:

- proves that the tagged commit belongs to `main` (`--require-main`) and validates release preflight, notes, manifest assessment, and source security findings,
- reuses exact-commit same-workflow candidate run proof separately for L0–L2 and NanoCore e2e and skips those tests only when each same job succeeded in its latest attempt; otherwise runs that job's tests,
- runs L5 smoke and the isolated fixed-path NanoHost installer gate without service lifecycle,
- builds the portable Skill and native amd64 and arm64 NanoHost assets and runs fresh-host NanoHost qualification on both targets,
- derives the image matrix from `containers/images.json`, fetches the already-proved exact-commit candidate image digests (Workers and App, where the App carries the digest reference of the Worker image from the same candidate run attempt), and smokes the exact App platform digests natively on amd64 and arm64,
- admits every candidate platform digest against `OPENKIT_SECURITY_FINDINGS` and attests keyless build provenance before assigning any release tag,
- promotes the admitted digests to immutable version (`<tag>`, `<version>`) and source-revision (`sha-<12-hex>`) tags while preserving `latest` unchanged for prereleases,
- creates the GitHub prerelease with the three portable archives, machine-readable manifest, shared checksum attachment and eight SBOM attachments,
- downloads and independently verifies the final assets, checksums, provenance attestations, and image digests,
- logs out of GHCR and verifies the exact `worker-common` digest anonymously.

Watch the run until the terminal verification job completes:

```bash
gh run list --workflow CI --branch "${OPENKIT_RELEASE_TAG}" --limit 1
gh run watch <run-id> --exit-status
```

## First worker-common Publication

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

GitHub creates a new container package as private.

The first `worker-common` publish therefore stops at the anonymous exact-digest gate until a repository administrator changes that package to public.

This one-time visibility change is an explicit external effect; record its authorization and observed result, then rerun the failed workflow without moving the tag.

The rerun proves and reuses the existing version and source-revision digest instead of rebuilding or overwriting it.

## Verify And Close

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

The workflow's `Verify published release` job is the deciding automatic publication check.

After it passes, inspect the public record and copy the tag, source commit, workflow run, image digests, repository and package visibility, portable checksum, manual-gate disposition, and NanoHost limitation into the release change record.

```bash
gh release view "${OPENKIT_RELEASE_TAG}" --json tagName,isDraft,isPrerelease,assets,url
gh run view <run-id>
```

Close the release change record only when the workflow is green, the GitHub Release is published with exactly thirteen attachments (the three archives, the eight SBOM attachments, `openkit-release-<tag>.json` and `SHA256SUMS`), both downloaded NanoHost archives pass the shared contained staging verifier, and `worker-common` is anonymously inspectable by digest.

### Synthetic Stable Promotion Rehearsal

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

The standing scratch grant covers prereleases only. Under the engineer's 2026-10-16 experimental-use authorization, the coordinator granted [one synthetic stable rehearsal](legacy:docs/specs/20260829-release_management.md#bounded-synthetic-stable-rehearsal) in `notrucked/openkit` and its own packages. The [decision record](legacy:docs/decisions/20261016-bounded_stable_promotion_rehearsal.md) documents that grant. The `v0.0.N` check in `.github/workflows/release-promotion.yml` neither grants permission nor shows whether the exception has been used. Before starting, confirm that the grant remains unused. If the outcome is unknown, stop and inspect it. Another stable identity requires a separate decision.

The exception covers one unused synthetic stable tag on its already published synthetic prerelease commit, its scratch GitHub Release and scratch-only Latest changes, one immutable same-tag retry and one negative retry check. It permits no production stable release or Latest change, change to production preflight, new scratch owner, visibility change or credential change.

Only within that grant, select the unused synthetic stable version `v0.0.N` and a prerelease in that version. Prepare and publish the prerelease in `notrucked/openkit` through the actual candidate, manifest and download-verification path. A synthetic reviewed assessment belongs only to that fixture. Retain the production repository's releases, tags, image identities and Latest observations before and after the rehearsal and prove equality.

After the source prerelease and its exact-P tag run pass, push the one authorized unused synthetic stable tag on that same commit. Watch `release-promotion.yml` through verified publication. The workflow checks the source run's current attempt and required native/publication jobs, the source manifest and reviewed notes, all platform indexes and immutable tags, and all thirteen attachments before changing scratch pointers. It copies the same indexes and attachments without rebuilding or repacking. The stable title names the stable tag; attachment names and the manifest retain the source prerelease identity.

Rerun the entire stable workflow once to prove complete immutable reuse. It must verify without image promotion or Release edits, and Latest must still identify that stable release. Run a separate no-write negative retry check against altered source or superseded-Latest observations and retain its refusal; do not move a live pointer to produce the negative case. A partial or unknown outcome stops for inspection. A rehearsal success authorizes no production stable release and proves no real-host qualification, story pass or Worker readiness.

## Failure And Retry

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Never move, force-push, delete, or overwrite a published release tag or promoted image tag.

Before promotion, a build or smoke failure may be retried under the same tag because no release image tag exists.

After partial matrix publication, rerun the same tag only when the workflow proves that every existing version, version-without-`v`, and source-revision tag is complete and resolves to one recorded digest; matching images are reused and missing image identities are built.

A partial or conflicting tag set fails closed and requires operator inspection.

An existing published GitHub Release is immutable to the workflow; a rerun verifies it but does not edit notes or replace assets.

A current stable tag may be rerun only while its `latest` image tags still resolve to its recorded digests; a superseded stable tag or a stable publication that did not complete `latest` fails closed and requires a new stable tag on a new commit rather than moving `latest` backward.

A behaviorally incorrect or ambiguous promoted artifact requires a new prerelease or patch tag on a new commit and applicable publication authorization.

Record every partial publication, failed boundary, observed digest, corrective decision, and superseding tag in the release change record.

## Web Bundle Size

Web bundle-size warnings are informational because the Web UI is a professional-workspace SPA and may later be embedded in a desktop application.

Do not split chunks or change the Vite warning threshold without a measured performance objective owned by an accepted Web change.

## Generated Records And Manifest

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Before freezing P, generate a draft from accepted change descriptions and carried-forward issue dispositions, then review its meaning:

```bash
node scripts/release-record.mjs --tag v0.2.0-rc.N --draft-input /example/private/accepted-work.json --output /example/private/notes-draft.md
```

The draft input has nonempty `changes`, `upgrade`, and `knownIssues` arrays (`upgrade` defaults to fresh-install guidance when omitted on legacy callers). Commit only the reviewed three-section notes input (`v0.2.0-rc.13` and later). The primary owns release notes and change records.

The existing uploader and verifier require the manifest attachment. Commit `release-notes/<tag>.manifest.json` with the reviewed compatibility/recovery assessment before freezing P; `scripts/release-preflight.mjs`, `scripts/release-record.mjs`, and [candidates of v0.2.0](../decisions/20261224-candidates_of_0_2_0_are_published.md) enforce its closed schema (for `v0.2.0-rc.N` and `v0.2.0`, `migrationFree` and `retainedDataCompatible` are `false`, `configurationCompatible` is its evidenced boolean, and `previousAppImageId`, `recovery`, and `forwardMigration` are omitted; compatible updates carry the bound predecessor fields). The tag preflight refuses missing or unassessed facts. Neither CI success nor an authorized reset is a compatibility assertion. The producer joins P and the observed App index digest instead of accepting authored substitutes. The manifest lists the three archive and eight SBOM checksums; `SHA256SUMS` additionally checksums the manifest itself without a circular entry. Existing published releases remain immutable. Generate the manifest from existing image JSON, portable checksums, and the explicit reviewed compatibility assessment:

```bash
node scripts/release-record.mjs --tag v0.2.0-rc.N --sha FULL_COMMIT --repository example/project --records /example/private/image-records --checksum-file /example/private/SHA256SUMS --assertions /example/private/assertions.json --manifest-output /example/private/openkit-release-v0.2.0-rc.N.json
```

The assertion shape is documented in the [tests guide](../../tests/README.md). Missing or unknown compatibility stops generation. It does not replace protected host compatibility assessment or authorize a migration or rollback.

For a private closeout projection, supply `--header /example/private/header.json` and `--qualification-summary /example/private/summary.json` to `scripts/release-record.mjs`, which imports the unchanged notes producer. The producer renders bounded stage results and kit-generated rows for the twelve cases and the DeepSeek pre-effect refusal check. Do not edit immutable published notes to append post-publication results; retain closeout in the existing release change record.

## Automatic Deployment Boundary

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Follow [the component update command](../../scripts/host-worker-update/README.md#external-operator-command), [Persistent Live Acceptance](persistent-live-acceptance.md#release-update-projection), and [candidates of v0.2.0](../decisions/20261224-candidates_of_0_2_0_are_published.md). `a1` and `a2` are production, take only published versions, and are excluded from automation. Supply the target explicitly, retain separate component results (`components-result.json`), and prove selected existing Workspace content through public reads. App receipt authentication predicates alone do not establish that content continuity. The App procedure uses prepare, idle preflight, start once, and status of the known request ID. Unknown handoff results require inspection of that ID, never a new start.

Use the external [component update command](../../scripts/host-worker-update/README.md#external-operator-command) for the bounded App→NanoHost→Worker sequence. It requires protected invocation inputs, an independent retained deployment binding and current grant, verified old and target NanoHost archives, and the qualified canonical systemd posture. Its concrete adapters invoke the existing component owners. The standalone App-only CLI in `scripts/release-update-app.mjs` remains disabled.

The App stage preserves the existing helper replacement and first-upgrade refusal. Private inputs pin the verified target helper checksum; current helper, summary, identity and authority evidence must agree before interruption. The NanoHost stage uses the unchanged installer after complete fencing, inhibition and old-payload retention, and joins nonce-bound host inspection with pre- and post-inspection `server-admin` runtime-target observations. Worker activation retains its exact administrator-decision boundary. Each component records its own outcome; an unknown result stops dependent work without replay or automatic recovery. Configuration and activation success do not prove a Worker Turn, retained-work continuation or release qualification.

Before the first workflow substitution, run `node scripts/release-tests.mjs --inventory-only`. Repeat this proof when suite-selection or command inputs change. Routine CI executes only the admitted coverage recipe.

Historical cadence issues `#193`, `#225`, and `#240` are closed (closure alone makes no claim about product behavior); current release blockers are tracked in the [GitHub issue tracker](https://github.com/lingkaix/openkit/issues) and checked per step 4 of [Candidates Of v0.2.0](#candidates-of-v020).

## Cadence Commands

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Use `node scripts/ci-premerge.mjs --repository <owner/repository> --branch <branch>` after pushing a reviewed branch, or add `--tag <tag> --run <ci-run-id> --golden-run <golden-run-id>` when promoting a proved `dev` candidate wave `W` ([dev wave candidate promotion](../decisions/20270102-dev_wave_candidate_promotion.md)). Without `--run`, it dispatches the release gate and inspects its exact head; with `--tag` and `--golden-run`, it verifies `origin/main` ancestry, the latest-attempt `ci.yml` candidate run and live GHCR `registry-admission-<attempt>` bindings, and the paired build-mode `golden-path.yml` run on `W`. Only an explicit `--merge` requests the ordinary fast-forward to `main`. Use that option only when `main` writes are authorized. A changed branch or `main` requires a new observation. This helper does not configure remote branch protection.

For `v0.2.0-rc.N` and `v0.2.0`, before running the candidate wave, run `pnpm release:prepare -- --tag <intended-tag> --previous-tag <previous-release>` (with optional `--plan <plan.jsonl>` for a terminal-only closed-row summary). It verifies `origin` tag and `main` ancestry through `git ls-remote`, refuses any existing target or untagged draft in `release-notes/`, and creates `release-notes/<tag>.manifest.json` and `release-notes/<tag>.md` exclusively for operator review and commitment before candidate CI runs. This command never overwrites or deletes files and never creates release authorization or a tag.

For `v0.2.0-rc.N`, use [Candidates Of v0.2.0](#candidates-of-v020) for the `dev` candidate wave (`ci.yml` plus build-mode `golden-path.yml`), `pnpm release:clear` source and image clearance, and direct fast-forward promotion of `W` to `main` without a `release/<tag>` branch or second candidate build. Do not use the [direct stable coordinator](#direct-stable-admission-commands) to admit a prerelease.

After the authorized development-machine deployment update, run `node scripts/release-post-smoke.mjs --target <explicit-loopback-http-origin> --params <private-read-parameters> --output <new-private-directory>`. Parameters name `repository`, `tag`, exact `sha`, successful tag `runId`, the running App `container`, and one to eight `reads` with public `operation`, `input` and the prior canonical result `sha256`. For a bridge container, the loopback port must map directly to the App container port 8080. For a host-network container, Linux `ss` must show explicit loopback binds and expose their listener PIDs. The script checks that these PIDs belong to the Docker cgroup of the inspected container's init PID. Docker must resolve to a local Unix socket. The script pins its inspections to that socket and rejects remote endpoints. Use the reviewed published checkout and Node.js 24 or 26. The script verifies downloaded Skill checksums, invokes its bundled CLI through existing credential handling, and checks publication, running-container identity and retained read results. It never updates or resets the deployment. A failed observation requires investigation. Run an affected story when needed. Required L6 cadence and all Worker qualification cases remain unchanged. No local deployment success is implied by the script's unit fixtures.

Use `node scripts/release-tests.mjs --node-inventory` to inspect the root and recursive script Node test files and their separate full-gate host owners. Both `test:unit` and the release root shard use this selection. The shard artifact records its file list; aggregate admission rejects missing or repeated files. Newly merged files such as the Worker-environment regression enter automatically. The five Worker-update script tests each run once. Their native fixture requires Linux, the NanoHost Rust pin and its same-checkout live-inspection producer; the root lane fetches the locked Cargo inputs before the fixture compiles offline. Container-subject tests stay in their existing full host lane, and explicitly opted-in Python host fixtures remain separate. During an active CI hold, do not dispatch branch measurements. Resume after `main` is green and the branch includes the accepted fixes and pending release changes; each measurement must name its exact new SHA.

## Hosted Scratch Fixture

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Only the standing scratch grant for `notrucked/openkit` admits this fresh disposable Linux amd64 fixture. It replaces no real prerelease or deployment gate. Use an already published scratch prerelease P with a successful tag publication and public verification. Review and commit the control implementation C separately. Push C to the scratch-only branch `scratch/cadence-smoke/<full-C>`, register the workflow on scratch `main` if needed under the existing scratch-main grant, and dispatch `release-scratch-smoke.yml` on that exact branch with `control_sha=<C>`, `source_sha=<P>`, `tag=<scratch-prerelease>` and `publication_run=<successful-tag-run>`. The workflow rejects another repository, trigger, fork, source revision or control branch. Do not dispatch it from a mutable generic branch. All actions are pinned, and no fixture build or cache is used.

The workflow installs the pinned Node and pnpm tools and P's frozen-lockfile verifier dependencies without install scripts or caches. The preparation step uses only the GitHub-created job token to read publication evidence, download the published CLI and pull the published App digest. Temporary registry authentication stays outside checkouts and uploads and is deleted after the pull. The fixture process starts with a cleared environment; no job token, inherited CLI credential or engineer credential enters the App or published CLI. It creates one attempt-specific synthetic Workspace, reads its stored record before restart, observes stop/start with the same image and Data Root, and checks the unchanged expected read hash after readiness. Cleanup runs on either outcome and is checked separately, with its own observed start and end times. It refuses unowned temporary directories and foreign resource labels. Only the selected non-secret result file is uploaded. A cleanup failure is not a completed rehearsal.

After the job succeeds, use the exact reviewed control checkout and repository-read access: `node scripts/release-scratch-smoke.mjs verify --control <C> --source <P> --tag <scratch-prerelease> --publication <tag-run> --run <smoke-run> --not-before <reviewed-UTC-start> --valid-until <reviewed-UTC-end> --output <new-private-result-file>`. The verifier reads current publication and smoke attempts and successful steps from repository APIs, selects one immutable non-expired attempt artifact, and verifies the downloaded ZIP against the API digest before reading its JSON. It checks subject/control, published image and asset identities, fixed read inputs, a real normal restart, cleanup and the actual observation interval. It rechecks attempts before acceptance. Download time never refreshes evidence. Retain failed observations and measure through cleanup and local verification. This proves only the selected host-independent amd64 predicates; it proves no actual development-machine installation or retained user data, upgrade, migration, rollback, crash recovery, arm64, Worker, NanoHost, production or L6 result.

## Task Entry Index: Cut A Release

Use this repository-controlled reading order; it adds no rule.

1. Start with [AGENTS.md](../../AGENTS.md) and the current and still-binding contracts listed at the [start of this guide](#release-cookbook). For the reasons behind the current checks, read [candidates of v0.2.0](../decisions/20261224-candidates_of_0_2_0_are_published.md), [prerelease admission](../decisions/20261225-prerelease_has_no_second_admission.md), [registry record producer](../decisions/20261225-registry_record_has_one_producer.md), [dev wave candidate promotion](../decisions/20270102-dev_wave_candidate_promotion.md), [release-promotion.json](../core/release-promotion.json), this cookbook, and [Persistent Live Acceptance](persistent-live-acceptance.md).
2. Read [Contract Evolution](../core/contract-evolution.md) (including [Storage Cutover](../core/contract-evolution.md#storage-cutover), `A-EVO-26`, `A-EVO-29`), [Testing And Verification](testing-and-verification.md), [Toolchain](../toolchain.md#security-tool-provisioning), and the [Retained Format Register](../core/retained-format-register.json).
3. Use the [release-notes guide](../../release-notes/README.md) and [workflow guide](../../.github/workflows/README.md) for publication mechanics, then execute [Candidates Of v0.2.0](#candidates-of-v020) for a `v0.2.0-rc.N` prerelease or [Direct Stable Path](#direct-stable-path) for a direct stable release.
