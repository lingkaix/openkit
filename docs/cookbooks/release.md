# Release Cookbook

Use this cookbook to prepare, authorize, publish, verify, and record one OpenKit product release.

The owning contract is [`legacy:docs/specs/20260829-release_management.md`](legacy:docs/specs/20260829-release_management.md).

## Current Release Posture

`v0.1.1` was the final release to use an RC before the 1.0 release cycle. It was publication-only. The next stable release is the direct stable `v0.2.0`. Before it, candidates are published under [Candidates Of v0.2.0](#candidates-of-v020). Each of these versions needs a new installation on an empty Data Root. Storage changes land on main before the release. Apply any urgent fix as the next new stable patch.

A production host takes a version only from the published GitHub Release and the GHCR images of its exact tag. Nothing is built or tested on such a host.

The repository is public, and only `worker-common` is required to be anonymously public in GHCR. Visibility changes need separate authorization.

### Stable Promotion Notes

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Use this procedure only for a release cycle that uses prereleases. Select the reviewed notes from the prerelease being promoted and retain its unresolved items. Verify exact source, image and asset identity. The reserved engineer gate covers the resulting stable notes and publication.

## Frozen Storage Release

For the v0.2.0 reset, follow the [storage cutover gate](legacy:docs/specs/20260829-release_management.md#v020-storage-cutover). The prerelease deployment, story and promotion procedures in this cookbook describe the predecessor release process. Storage lands on main with green CI. v0.1.1 is publication-only. A host leaves its installed build through a new installation of a published version. Any emergency fix for v0.1.1 starts on a branch from its tag.

Before first reinstall, record both kernel fitness results, the NanoHost nonce file and transcript with restart read-back and release proof, the pinned external shape probes, current-authority restore/MOVE results, and a paired rollback rehearsal. Verify exact release provenance, image and archive digests. Record the fresh-root requirement and affected deployment scope. The in-platform helper refuses the 0.1.x to v0.2.0 transition.

Use the cold-archive and reinstall steps in the [serial host procedure](persistent-live-acceptance.md#v020-storage-reinstall). Keep the predecessor cold archive and image together for rollback and keep production intake closed until dev, a1 and a2 all pass. After cutover, a service-only change uses the normal in-platform update path under the existing deployment eligibility and recovery checks when the four compared journals are unchanged. Verify normal readiness, configured NanoHost, and current credentials.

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

`v0.2.0-rc.N` is the only prerelease of a 0.x version that this repository publishes. It becomes a GitHub Release that is marked as a prerelease, with GHCR images under its exact version. It never moves `latest` and grants nothing for the stable `v0.2.0`, which keeps the [Direct Stable Path](#direct-stable-path).

1. Commit `release-notes/<tag>.md` and `release-notes/<tag>.manifest.json`. Keep one unused notes input in the tree: remove the input of a candidate that was never tagged. The assessment is the one of a fresh installation: `migrationFree` and `retainedDataCompatible` are false, and it names no `previousAppImageId`, `recovery` or `forwardMigration`.
2. Land the reviewed commit on main by fast-forward. Its complete main run builds, smokes and records the candidate images, and proves the preflight, the notes, the native NanoHost builds, the packaging and the qualification. It publishes nothing under a version. The run must end with success.
3. Take the image digests from the `candidate-registry` record of the newest successful candidate run of that commit. The tag uses exactly this run, so start no further candidate run on the commit. Scan the digests, and write one record for each critical or known-exploited finding of the images and of the source. A record that says `not_affected` needs a reviewer who is not its author. For every release candidate before the final `v0.2.0`, the engineer decided on 2026-12-24 that the publication does not wait for the engineer's acceptance (ENG-RC-SECURITY-TRACK-1224, ENG-RC-RULES-TO-FINAL-1224). Each entry is recorded with its reason and its expiry and is tracked. The check knows such an entry only as `accepted` with the decider role `engineer`, so its reason names this ruling and says that the engineer did not read the entry. The engineer decides who accepts the findings of the stable `v0.2.0`. An entry ends with the next candidate or after 30 days, whichever comes first, and each candidate is scanned again. When a fixed version exists upstream, take it instead of renewing the record. Act on a known-exploited finding at once. Check the complete register against the digests with `check-security.mjs --release` and `release-security.mjs` before the coordinator sets the repository secret `OPENKIT_SECURITY_FINDINGS`. Scan the same digests again shortly before the tag.
4. `release-publication-check.mjs` and `release-coordinate.mjs` compare a prerelease with an unchanged earlier publication and refuse this case. The person who sets the tag checks the same facts by hand and records them: the commit is reviewed and in main, its candidate run and every job of it succeeded, the version is unused as a tag, as a GitHub Release and in GHCR, no issue that blocks the release is open, and the publication is authorized for this tag.
5. Set the tag on the commit and push it. All admissions, the native smoke and the qualification finish before the first image gets its version. A failure before that point leaves nothing published. A fault of the source needs a new commit and the next `N`; never move a tag.
6. Follow [Verify And Close](#verify-and-close), and check that `latest` still names the earlier stable release on GitHub and in GHCR. A host installs only after that.

## Direct Stable Path

The [release specification](legacy:docs/specs/20260829-release_management.md#direct-stable-path) defines this path from v0.2.0.

### Prepare The Release

Fetch main and match its current head to its exact successful complete CI batch. Record the head as P, the green run and the P cut time. Commit the reviewed stable notes and compatibility assessment in publishing commit C. Record P, C, the reviewed P-to-C diff, the intended tag, controlled asset set, visibility and known-defect dispositions. Land an ordinary notes-only C through the release-subject guard. That preparation needs no separate pre-merge gate. Give every fix its issue and close the issue when the fix lands.

### Candidate CI

Use the complete main-push gate on C, or select `release-gate` or `full` on main at C. Each selection runs complete L0–L5 including L4 Web e2e, source and deterministic assertion preflight, native construction and exact-digest smoke, portable packaging, the full fresh-host NanoHost matrix, source and image security, registry admission, and the publication and attestation dry-run. Local preflight, packaging and smoke serve diagnosis. Keep the successful run and attempt. C is the binding for the manifest, candidate indexes, stable tag and any permitted registry refresh.

Commit `release-notes/<tag>.md` and `release-notes/<tag>.manifest.json` in C. Native jobs push by digest and assemble an index under a candidate-only reference. Qualify each exact portable archive using the pin-derived Gateway and source-license inputs in the [scripts guide](../../scripts/README.md#release-inputs-and-verification). Fresh-host qualification retains the archive, profile and machine bindings, the hard host verdict and the resource recommendation. A `cannot-check` or `requirements-unmet` result refuses qualification. The contained verifier retains its host-check exemption. The host check and staging installer use Python 3.8 or later at `/usr/bin/python3`.

For v0.2.0, retain the two exact-C fitness results from [Storage Cutover](legacy:docs/specs/20260829-release_management.md#v020-storage-cutover) and the reviewed fresh-install assessment before tagging. The assessment omits `previousAppImageId` and does not name a recovery value.

### Publication-Path Proof Before Tagging

Inventory the exact source and six platform digests after registry admission. The release coordinator checks the scoped register, sets `OPENKIT_SECURITY_FINDINGS` as a secret in the protected candidate environment and approves its waiting job. Retain its successful exact-C run, attempt and read-only registry observation.

Configure the `candidate-release-security` environment with required release-coordinator review and restrict deployments to main. Set the checked `OPENKIT_SECURITY_FINDINGS` secret in that environment. Its JSON export accepts the existing compressed transport and has `schemaVersion: 1`, `scope`, `validUntil`, `register`, and `qualification`. The scope contains `repository`, `tag`, `sha`, `runId`, `attempt`, and `images`. Each image contains `id`, its index `digest`, and `platforms` with the exact platform and digest. Print the exact scope from the candidate run's registry-admission artifact with `node scripts/release-direct.mjs scope <registry-admission.json>`. Set `validUntil` to a UTC time within eight hours. The published proof expires sooner if an admitted finding's review expires first. The nested register retains its existing schema.

The release coordinator reads the owners' reports before approval and records `workerReadiness` in `qualification`. Confirm that the Worker report covers the selected candidate build and digests. Each report entry records its observed `sourceCommit`, `conclusion: success` and `evidenceSha256` over the original report bytes as lowercase hex. For v0.2.0, also record the storage-cutover `storageSchema` and `storageDegraded` reports on C. Record the SHA-256 of the canonical reviewed assessment JSON in `qualification.assessmentSha256`. Use `sha(canonical(facts))` from `scripts/release-safety.mjs` over the parsed `release-notes/v0.2.0.manifest.json` on C. Do not record a `pairedRestore` report. Retain the original reports privately. The candidate proof carries only the qualification results and evidence digests. A missing or failed result, a different source, or an assessment digest that differs from the reviewed assessment refuses admission.

Obtain the engineer’s exact authorization for the stable tag, C and candidate attempt, and confirm unused immutable identities or the permitted retry. Keep both complete issue observations privately. Compare each against the same reviewed decision projection. Ignore unrelated label and comment timestamp changes. Refuse missing pages, new applicable blockers and changed reviewed dispositions. Rerun offline admission with the current evidence just before tagging.

Push the authorized tag on C. The tag refuses missing or stale candidate evidence and has no fallback or fresh L0–L3 runs. It checks identity and authority, signs under the stable tag, publishes the immutable candidate payload, then verifies exact signatures, attachments and all Latest aliases through independent readback. Preserve an existing publication. A permitted retry uses the original C, current candidate proof and matching immutable identities.

### Direct Stable Admission Commands

Use `release-prepare.mjs` with the previous stable tag, private prior issue snapshot, and new private output directory. The previous stable release may retain its original prerelease notes and manifest names. Preparation resolves that published source before carrying forward known issues.

Use the same existing admission input fields for exact C, review, asset set, publication fingerprint, time window, flags and triage. Set `grant.exactGrant` and the repository variable `OPENKIT_STABLE_RELEASE` to the approved `<tag>@<sha>:<run-id>:<attempt>`. The grant's `publicationInputs` and the evidence's `publicationInputs` are the exact C fingerprint. Use true for `flags.githubLatest` and `flags.ghcrLatest`, and false for `flags.prerelease`.

Calculate `triage.decisionSha256` with `node scripts/release-coordinate.mjs --input <private-admission.json> --issue-review-hash <private-snapshot.json>` after reviewing applicability and disposition. Run `node scripts/release-coordinate.mjs --input <private-admission.json> --output <new-private-directory>` to check eligibility. The checker reads the configured grant through the repository Variables API. The admission reader needs Variables read access. [GitHub Actions variables](https://docs.github.com/en/rest/actions/variables#get-a-repository-variable) The authorized `--publish` invocation repeats the complete check before pushing the tag and retains its fresh issue snapshot. Supply a read-only `GH_TOKEN` for local predecessor observation where anonymous GitHub quota is unavailable. The predecessor reader uses that token only for the production repository's GitHub API.

### Rollout And Closeout

Follow the rule for production hosts under [Current Release Posture](#current-release-posture). Install the verified published release on a1 first. Run the golden path and exercise real use. Then deploy to dev. Deploy to a2 after a1 passes and dev is complete. The v0.2.0 storage reset alone proceeds dev → a1 → a2 so its first fresh-root boot occurs on dev. At each host’s cutover, stop writers and fence attempts before verifying the actually running predecessor and its matching cold archive. Follow the [serial reinstall procedure](persistent-live-acceptance.md#v020-storage-reinstall). A failed host check stops the dependent rollout. An S1 on a1 holds a2 and starts an immediate stable patch.

Record the golden path, affected stories and Worker results against the verified published stable build. Include the stable tag, C, exact digest, host attribution, scope, verdict, classification, evidence alias and digest. Use the [catalog’s actor and judge rules](legacy:docs/specs/20260529-l6_story_acceptance.md) and the [Worker case procedures](#codex-pi-and-opencode-v2). Carry-forward includes the public receipt and retained-data checks. The v0.2.0 reset uses its separate authorization and host evidence.

### Direct Stable Timing

Measure elapsed wall time from the recorded P cut to stable publication. Record candidate start on C, inventory completion, release-coordinator approval, candidate completion, tag push, independent verification and host acceptance separately. For v0.1.1, P was cut at 13:04Z before its batch turned green at 13:44:40Z. Stable publication was at 17:16:45Z, approximately 4 h 13 min after the cut. Independent verification completed at 17:22:04Z. Historical active agent-hours are unmeasured. Record active agent-hours and elapsed wall time separately across the same P-cut-to-publication interval on the first direct stable release.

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

Run the three runtime groups concurrently within the runtime owner's admitted capacity. Keep A to D sequential in each group's fresh Thread. Run all twelve cases after each deployment update. While DeepSeek stays disabled, check that a DeepSeek Worker selection is refused before any effect. Use the explicit target parameter in the [maintained kit](../../tests/README.md#release-round-acceptance-instrument). Worker-only qualification has no browser prerequisite. Retain every non-pass or unknown effect without automatic retry. L6 actor/judge rules remain separate.

The v0.1.0-rc.5 measurements project six to eight minutes with four admitted concurrent slots and adequate resources. This estimate does not establish a live concurrent pass. Retain stage timestamps in the compact release record.

## Post-Tag Catalog Stories

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

After the tag, follow the release cycle in [Catalog Stories](legacy:docs/specs/20260829-release_management.md#catalog-stories). The catalog stories are not a pre-tag gate, and a story run on an unpublished candidate is not release evidence. Run story 1 on the dedicated development machine from the public repository and published release assets. Keep any development checkout out of the Actor's installation flow. Use no disposable VM, and retain the installation as this machine's OpenKit deployment. Story 2 starts on the persistent deployment that carries an earlier published release's real data. Follow [Release Management's reset conditions](legacy:docs/specs/20260829-release_management.md#pre-stable-deployment-reset-and-protected-accounts) for a disclosed pre-stable reset. Use the [operator procedure](../../skills/openkit-ops/references/nanocore-operations.en.md#explicit-pre-stable-deployment-reset); the migration-free helper grant does not cover it. The [Release Exit Criterion](legacy:docs/specs/20260829-release_management.md#release-exit-criterion) owns pass, defect, rerun, and the release cycle. This cookbook does not copy the catalog. The pre-`v0.1.0` scope follows the engineer's interpretation of NONNEG-001 and COMPAT-001 in [Pre-Stable Data Continuity](legacy:docs/decisions/20261014-pre_stable_data_continuity.md).

Declare a read-only GitHub issue with an independently checkable title and state, a separate small issue authorized for an acceptance branch and pull request, and attempt-owned Workspace, Thread, filename, and marker inputs. Vary only equivalent fixtures or attempt-owned names. Do not reuse unrelated user work or broaden credentials to repair a prerequisite. Story selection authorizes no live deployment, Provider consumption, GitHub write, or approval. Obtain the existing effect-specific authority before execution.

Use public reads for the deciding product results and retain the returned ids and coverage. A terminal Turn alone does not prove its promised output. Inspect complete required Items, Artifacts, capability-call evidence, and Pending Requests. Note pagination and missing evidence. Use operator evidence for deployment byte identity and diagnostics only. Do not turn a private database write or a host write into a product success result. Installation qualification, destructive recovery, and NanoHost containment remain separate proofs under their owners.

## Worker Qualification

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Run the matrix below on the authorized staging deployment of the published build. This post-publication qualification has its own evidence. Record the published release identity and, for each case, the App, Web, NanoHost, and Worker artifact identities, retained component attribution, protected configuration identities without secret values, and the approved deployment target. The [Release Exit Criterion](legacy:docs/specs/20260829-release_management.md#release-exit-criterion) owns pass, defect, and rerun. Retain this evidence in the release record before the dependent rollout or, for 1.0-class cycles, before stable promotion.

### Codex, Pi And OpenCode V2

Execute every row below separately for each of Codex, Pi and OpenCode V2 using its configured real Worker path. That is four scenarios per runtime, twelve cases in all, not permission to substitute one runtime's pass for another's. Use a fresh Workspace-visible Thread for each runtime, retain its selected Agent and model/configuration identity, and execute sequential Turns on that same Thread after the preceding Turn is terminal. Accepted external behaviour retains its own classification under the release owner rather than becoming a fabricated successful output. While DeepSeek stays disabled, a DeepSeek Worker selection is refused before any effect. Re-admit DeepSeek only after an upstream `@deepseek-ai/dsh` release meets the criteria in [#868](https://github.com/lingkaix/openkit/issues/868).

| Scenario for each runtime | Expected observable outcome | Public record that proves it |
| --- | --- | --- |
| Plain reply | A benign prompt asks for one attempt-specific public synthetic sentence without quotation marks. The exact reply and terminal success are required; wrong, stale, empty, and refusal replies remain non-pass. | The exact Turn read and its completed assistant-message Item on the named Thread. |
| GitHub issue read through Gateway MCP | The Worker reads the designated issue through the Gateway-mediated GitHub MCP and reports its independently checked title and state without modifying GitHub. | The Turn and reply Item, completed GitHub read tool/capability-call evidence, and the GitHub issue's public read record. |
| Workspace file write | Ask the Worker to write the declared marker to an attempt-owned file in its authorized writable output root, read it back, submit the finished file with `work_artifact_submit` using the declared filename as its title, and report the matching filename and contents. | The exact terminal Turn, completed assistant Item, completed same-Turn `artifact-reference` Item for the submitted Artifact, and `artifact.read` of the submitted Artifact id. The Artifact's `turn-output` origin must identify that Turn, its title must match the declared filename, its exact UTF-8 `content.body` bytes must match the declared marker, and recomputing their digest must verify `contentDigest`; neither SSH nor the assistant's assertion is file proof. |
| Follow-up Turn on the same Thread | Ask a new Turn to read the earlier file again, submit it with `work_artifact_submit` using the same declared filename as its title and a new submission request id, and report the same filename and contents. The preceding Thread history remains readable. | The same Thread id, distinct terminal Turn ids, retained earlier Items and the requested follow-up assistant output prove conversation continuity. The follow-up Turn's completed same-Turn `artifact-reference` Item for its own submitted Artifact and `artifact.read` of its own submitted Artifact id prove file content: the `turn-output` origin must identify the follow-up Turn, the title must match the earlier filename, the exact UTF-8 `content.body` bytes must match the earlier Artifact and declared marker, and recomputing their digest must verify `contentDigest` and match the earlier Artifact's digest. An assistant assertion alone is not file-content proof. |

Worker-produced public file evidence uses synchronous `work_artifact_submit` on the built-in work MCP supply under [Worker Runtime Communication Model](legacy:docs/specs/20260629-worker_runtime_communication_model.md#workspace-and-artifact-plane-projections) and [Worker Agent Capability](legacy:docs/specs/20260703-worker_agent_capability.md#built-in-work-target). Finish writing before submission; the path must be a canonical absolute POSIX strict child of exactly one admitted output root with `registerAsArtifacts=true` and `retention=sync-on-turn-end`. Use the existing Artifact kind `file` and media type `text/plain` for the declared marker. The [Artifact owner](legacy:docs/specs/20260713-work_resource_interaction_model.md#artifact-and-item-lineage) binds the returned Artifact id to the producing Turn and submission request, with exact captured bytes and digest publicly readable through `artifact.read`. Artifact reads expose a title rather than a separate filename field; using the declared filename as the submission title makes the filename comparison explicit without claiming a public filesystem-path attestation. A follow-up Turn submits the same path under its own new request; the earlier Artifact remains immutable. The proof is the verified exported copy captured during each call, not a filesystem snapshot or an assistant assertion. Keep all six file cases in Worker qualification. Do not substitute operator import, an assistant-reported marker, a test-authored declaration, or an invented submission procedure.

## Record And Classify

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Use the [release owner's compact record](legacy:docs/specs/20260829-release_management.md#compact-release-record): one release-level header, one row per catalog story, and one row per Worker-qualification case.

Codes: P pass, K known defect, E accepted external, N new defect, T environment or tool failure, I inconclusive. The kit regenerates verdicts from retained product records. Independently check each non-pass row and each row it cannot decide. A pass row needs no additional narrative review. Preserve story-owned independent proof, including the actor's deciding recomputation and any L6 judge. Stop a prerelease when the stories run on it and its qualification cases have the evidence the release owner requires, together with every other release obligation. Before a stable promotion, every catalog story has its pass for the release cycle under the release owner, together with every other release obligation.

Keep complete evidence privately, including every story's declared input, runtime and model, Workspace, Thread, and Turn ids, expected and observed outcomes, public records, full required read coverage, classification, and defect linkage, plus the deployment receipt and attribution. The public record uses neutral evidence aliases and digests. It never contains a host name, a private path, a Thread id, or a transcript. Use the public `tests/support/release-round.mjs` runner through its one entry point and subcommands, documented with its parameter fields in the [tests guide](../../tests/README.md). The runner does not build an image or replace a container. The runner keeps parameters, the evidence directory, story-owned browser preflight with `prepare --purpose browser-story`, actor provisioning, evidence collection, summarize, cleanup, and the Worker qualification groups. Supply a private parameter file containing every deployment-specific value and no secret value, kept outside the repository or under ignored `temp/`. Use only synthetic placeholders in examples. Create one new private evidence directory per run and never reuse it. Pin the runner's commit and digest and the parameter-file digest. Its summarize mode regenerates verdicts and the compact row from retained evidence without a product effect. Do not copy or literally edit per-run scripts. The stage manager never retries, repairs, or approves on the actor's behalf. An approval in a story is the actor's user action through a public surface. Retain failed and incomplete runs and previous outcomes. A later run does not erase them.

Privately retain the run-window HTTP 502 and connection-reset counts, with explicit zeroes only where covered. Keep client-visible occurrences and available proxy and App coverage separate. Correlate overlapping observations. Do not double-count log lines. Retain timestamp, route, safe cause, and request correlation when available. Missing coverage is unavailable, not zero. Keep Worker failure counts by runtime for each Worker-bearing catalog story and for each qualification case, counted by distinct Turn, with each published failure code and cause verbatim after redaction, associated product records, and classification. A failed Turn with no published cause has unavailable cause evidence. Do not infer a Provider failure. Retain known defect records that predate the run, new defects, accepted-external boundary evidence, environment and tool failures, missing observations, cleanup outcomes, and unresolved blockers with the private evidence.

A telemetry file in an L6 evidence bundle is diagnostic. Its absence is recorded separately from public product outcomes. A 502, a reset, or a Worker failure requires attribution and is not automatic permission to classify it as external. Missing required product evidence makes the run inconclusive. The release owner decides readiness. The bounded publication grant remains separate from deployment and Provider-workload authority.

## Publication Authorization

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

A green gate does not authorize publication.

Apply [Publication Authorization](legacy:docs/specs/20260829-release_management.md#publication-authorization). The standing grant first covers `v0.1.0-rc.6`; stable and changed publication paths retain their reserved boundaries. Initially reconcile the blocker backlog and establish the label before relying on it. Collect current exact-P review/main membership, successful candidate jobs, baseline/input comparison, immutable-identity observations, triage dispositions/disclosures, and prerelease/Latest flags. Keep the evidence snapshot private and bound its validity window.

Run the offline mechanical admission check immediately before creating the tag:

```bash
node scripts/release-publication-check.mjs /example/private/publication-evidence.json
```

The check refuses every absent condition. Its input must come from retained actual observations; a producer's manually entered `success` value is not execution evidence. It creates no tag, changes no label, and supplies no authorization by itself. Stable publication, visibility, credential expansion, and strict-risk exceptions remain engineer-reserved.

### Baseline Evidence Fields

Copy the approved identity into `grant.baseline` from the separately approved baseline record. Do not derive approval from an unreviewed run. `grant.baseline` is a closed object with exactly the seven fields below; unknown approval fields refuse admission. Collect `baseline` from the actual repository tag and current run/attempt APIs, retaining the observations. The checker remains offline; fields supplied without those observations are not evidence.

| Field | Required value or observation |
| --- | --- |
| `grant.baseline.kind` | `scratch-rehearsal` for the approved changed-path scratch proof, or `production-tag` for an approved earlier real production tag. |
| `grant.baseline.repository`, `.tag`, `.sha` | Approved owner/repository, exact tag and full source commit. Scratch uses `notrucked/openkit` and a prerelease; production uses the target production repository. |
| `grant.baseline.workflow`, `.runId`, `.attempt` | Approved `.github/workflows/ci.yml`, numeric workflow run ID and positive attempt. |
| `baseline.repository`, `.tag`, `.sha`, `.workflow`, `.runId`, `.attempt` | Observed repository, tag, run `head_sha`, workflow path, run ID and current attempt; each must equal its approved identity field. |
| `baseline.event`, `.ref` | Observed `push` and `refs/tags/<baseline.tag>`, supported by the tag identity, run metadata and successful tag-only job executions. A branch push or manual run does not qualify. |
| `baseline.resolvedTagSha` | Commit obtained by resolving the actual repository tag, peeling an annotated tag if needed; must equal the run's `baseline.sha`. |
| `baseline.jobs[*].id`, `.name`, `.conclusion` | Actual attempt-specific job executions. Every required name must occur once and have a positive ID and `success`. Both native App smoke jobs remain required for native publication inputs. |
| `baseline.jobs[*].runId`, `.attempt`, `.sha` | Required executions' observed run ID, attempt and `head_sha`; must equal the enclosing observed baseline. Map API `run_id`, `run_attempt` and `head_sha` without replacing them with approved values. |

Keep the existing `baseline.publicationInputs`, candidate, identities, triage, freshness, asset-set and prerelease/Latest evidence. The complete immutable-Git publication comparison still decides input equality. This schema does not grant a new scratch owner, stable publication or any publication effect.

## Publish

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

After applicable publication authorization and mechanical admission:

```bash
git tag "${OPENKIT_RELEASE_TAG}"
git push origin "${OPENKIT_RELEASE_TAG}"
```

The tag push is the only publication trigger. Prerelease tags run `ci.yml`; synthetic stable rehearsal tags run the separately bounded `release-promotion.yml` path. Production stable publication is refused while R001 remains open.

The workflow then:

- proves that the tagged commit belongs to `main`,
- records exact-commit same-workflow candidate run proof separately for L0-L2 and NanoCore e2e and skips those tests only when each same job succeeded in its latest attempt; otherwise runs that job's tests,
- runs L5 and every other tag job, including preflight, portability and main membership,
- runs the isolated fixed-path NanoHost installer gate without service lifecycle,
- builds the portable Skill and native amd64 and arm64 NanoHost assets,
- derives the image matrix from `containers/images.json`,
- pushes digest-only multi-platform image candidates,
- smokes each exact candidate digest on every declared platform,
- promotes the passed digest to immutable version and source-revision tags,
- preserves `latest` for prereleases,
- creates the GitHub prerelease with the three portable archives, machine-readable manifest, shared checksum attachment and the eight SBOM attachments,
- downloads and independently verifies the final assets and image digests,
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


### Pre-stable Data Root Baseline Qualification

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Before `v0.1.0`, follow [Release Management](legacy:docs/specs/20260829-release_management.md) and the accepted [single-baseline decision](legacy:docs/decisions/20261114-pre_release_sql_baselines.md). Qualify the exact current candidate with one fresh Core baseline and one fresh Workspace baseline; keep the independent User and App journals unchanged.

Use the real native setup, Notebook, domain, backup and close owners. Check current schema and security constraints, real publication/readback, one Core and Workspace ledger row each, read-only connections, integrity and foreign keys, supported-ledger refusal, rollback and truthful physical/FULL acknowledgement. Preserve failed or incomplete observations rather than inferring qualification from source inspection.

Do not append a synthetic journal entry, construct a previous-RC corpus or run an intermediate pre-release upgrade rehearsal. Later pre-release schema changes edit the current baseline directly, without a format bump. This retires the old G5 upgrade instrument, not current Worker release admission, ordinary backup/restore lifecycle, first-stable continuity requirements or actual retained evidence. It authorizes no reset or deletion of deployed data.

### Synthetic Stable Promotion Rehearsal

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Use only the coordinator's [bounded exception](legacy:docs/decisions/20261016-bounded_stable_promotion_rehearsal.md). Select one unused synthetic stable version `v0.0.N` and a prerelease in that version, then prepare and publish the prerelease in `notrucked/openkit` through the actual candidate, manifest and download-verification path. A synthetic reviewed assessment belongs only to that fixture. Retain the production repository's releases, tags, image identities and Latest observations before and after the rehearsal and prove equality.

After the source prerelease and its exact-P tag run pass, push the one authorized unused synthetic stable tag on that same commit. Watch `release-promotion.yml` through verified publication. The workflow checks the source run's current attempt and required native/publication jobs, the source manifest and reviewed notes, all platform indexes and immutable tags, and all thirteen attachments before changing scratch pointers. It copies the same indexes and attachments without rebuilding or repacking. The stable title names the stable tag; attachment names and the manifest retain the source prerelease identity.

Rerun the entire stable workflow once to prove complete immutable reuse. It must verify without image promotion or Release edits, and Latest must still identify that stable release. Run a separate no-write negative retry check against altered source or superseded-Latest observations and retain its refusal; do not move a live pointer to produce the negative case. A partial or unknown outcome stops for inspection. A rehearsal success authorizes no production stable release and closes no R001, story or Worker gate.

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
node scripts/release-record.mjs --tag v0.1.0-rc.6 --draft-input /example/private/accepted-work.json --output /example/private/notes-draft.md
```

The draft input has nonempty `changes` and `knownIssues` arrays. Commit only the reviewed two-section notes input. The primary owns release notes and change records.

The existing uploader and verifier require the manifest attachment. Commit `release-notes/<tag>.manifest.json` with the six reviewed compatibility/recovery facts before freezing P; see [Release Management](legacy:docs/specs/20260829-release_management.md#machine-readable-release-manifest). The tag preflight refuses missing or unassessed facts. Neither CI success nor an authorized reset is a compatibility assertion. The producer joins P and the observed App index digest instead of accepting authored substitutes. The manifest lists the three archive and eight SBOM checksums; `SHA256SUMS` additionally checksums the manifest itself without a circular entry. Existing four-attachment releases remain immutable. Generate the manifest from existing image JSON, portable checksums, and the explicit reviewed compatibility assessment:

```bash
node scripts/release-record.mjs --tag v0.1.0-rc.6 --sha FULL_COMMIT --repository example/project --records /example/private/image-records --checksum-file /example/private/SHA256SUMS --assertions /example/private/assertions.json --manifest-output /example/private/openkit-release-v0.1.0-rc.6.json
```

The assertion shape is documented in the [tests guide](../../tests/README.md). Missing or unknown compatibility stops generation. It does not replace protected host compatibility assessment or authorize a migration or rollback.

For a private closeout projection, supply `--header /example/private/header.json` and `--qualification-summary /example/private/summary.json` to `scripts/release-record.mjs`, which imports the unchanged notes producer. The producer renders bounded stage results and kit-generated rows for the twelve cases and the DeepSeek pre-effect refusal check. Do not edit immutable published notes to append post-publication results; retain closeout in the existing release change record.

## Automatic Deployment Boundary

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Apply [Bounded Test Deployment Update](legacy:docs/specs/20260829-release_management.md#bounded-test-deployment-update). `a1` and `a2` are production, take only published versions, and are excluded from automation. Supply the target explicitly, retain separate component results, and prove selected existing Workspace content through public reads. App receipt authentication predicates alone do not establish that content continuity. The App procedure uses prepare, idle preflight, start once, and status of the known request ID. Unknown handoff results require inspection of that ID, never a new start.

Use the external [component update command](../../scripts/host-worker-update/README.md#external-operator-command) for the bounded App→NanoHost→Worker sequence. It requires protected invocation inputs, an independent retained deployment binding and current grant, verified old and target NanoHost archives, and the qualified canonical systemd posture. Its concrete adapters invoke the existing component owners. The standalone App-only CLI in `release-update-app.mjs` remains disabled.

The App stage preserves the existing helper replacement and first-upgrade refusal. Private inputs pin the verified target helper checksum; current helper, summary, identity and authority evidence must agree before interruption. The NanoHost stage uses the unchanged installer after complete fencing, inhibition and old-payload retention. Worker activation retains its exact administrator-decision boundary. Each component records its own outcome; an unknown result stops dependent work without replay or automatic recovery. Configuration and activation success do not prove a Worker Turn, retained-work continuation or release qualification.

Before the first workflow substitution, run `node scripts/release-tests.mjs --inventory-only`. Repeat this proof when suite-selection or command inputs change. Routine CI executes only the admitted coverage recipe. The initial local inventory check collected equal inventories for all ten Vitest suites, totaling 9,340 cases, in about eight minutes; the comparison after rebase repeated the check with 9,351 equal cases; that local timing is not a CI timing guarantee.

## Planning Allowance

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

| Step from frozen P | Projected duration | Basis and limitation |
| --- | --- | --- |
| Exact-P candidate gate | About 43 minutes after deduplication | rc.4/rc.5: 64m53s/65m42s; subtracting rc.5's overlapping 22m39s unit execution is an inference. |
| Tag publication and verification | 35 to 45 minutes | rc.4/rc.5: 35m23s/44m56s; assumes unchanged admitted publication path. |
| Deployment update | 5 to 15 minutes | Unmeasured clean sequence; rc.5 App start-to-success was 32s, but component update required failure/workaround diagnosis. |
| Concurrent Worker qualification | 6 to 8 minutes | rc.5 longest runtime group 4m49.795s plus overhead gives 5m55.623s; live concurrency remains to be measured. |
| Total | About 90 to 115 minutes, rounded | Conditional projection, not a guarantee or timeout. Admission-proof overhead and remaining deployment blockers can defeat it. |

[The ruling](legacy:docs/decisions/20261014-release_cadence.md#reason) links the measured CI runs. Retain actual stage timestamps on the first eligible release. Concurrency preserves twelve submitted Turns per release and changes no Provider-consumption budget.

Issue #193 is closed as superseded by the post-tag policy. Issue #225 (promote without rebuild) is closed, and issue #240 (doctor Skill compatibility and App-update availability) is open and was deferred to 0.1.x by the release disposition. Follow the release owner's [corrected priorities](legacy:docs/specs/20260829-release_management.md#implementation-gaps); this builder performs no GitHub issue mutation.

### Cadence Commands

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Use `node scripts/ci-premerge.mjs --repository <owner/repository> --branch <branch>` after pushing a reviewed branch. It dispatches the release gate and inspects its exact head. `--run <id>` inspects an existing run. Only an explicit `--merge` requests the ordinary fast-forward to main. Use that option only when main writes are authorized. A changed branch or main requires a new observation. This helper does not configure remote branch protection.

For a release cycle that uses prereleases, before selecting its publishing commit, run `node scripts/release-prepare.mjs --repository <owner/repository> --tag <intended-prerelease> --previous-tag <previous-release> --previous-record <previous-snapshot-or-record> --baseline-sha <proved-publication-commit> --output <new-private-directory>`. It writes generated facts, the complete issue snapshot, a reconciliation delta and a two-section notes draft. The first import of a legacy Markdown record conservatively reports changed rows because that record contains no observed metadata. Review meanings, inclusion and known issues; commit the final notes before P selection. Use `--validate <record>` to reject nonexistent SHA references in an authored record. This command never creates release authorization or a tag.

For an authorized real prerelease, prepare the existing private offline-admission JSON, including its approved grant, exact review, evidence window, baseline run and issue dispositions. Set `triage.snapshotSha256` to the reviewed preparation snapshot hash. Run `node scripts/release-coordinate.mjs --input <private-authored-json> --output <new-private-directory>`. The command observes current facts and runs the same offline admission predicates. The complete issue snapshot must still match the reviewed hash. `--publish` additionally repeats the collection and admission, then creates and pushes only the exact eligible tag. This option is not authority to publish. The command refuses changed observations, unavailable evidence and implicit same-tag recovery; inspect an unknown push result before retrying. Keep all private bundles untracked. A scratch rehearsal still uses the existing separate bounded grant and must prove every changed publication path.

The local coordinator reads registry evidence through repository access only. Set the reviewed admission window to cover the CI registry inspection interval. `registry.runId` defaults to the complete candidate run. For a fresh snapshot or permitted immutable retry, dispatch `ci.yml` on exactly P with `gate=registry-admission`, `candidate_run=<successful-candidate-run>` and `candidate_tag=<intended-tag>`, wait for success, and set `registry.runId` to that observation run. It reuses the original candidate artifacts and does not rebuild images. Missing, expired, conflicting or stale evidence refuses admission; downloading it again does not refresh it.

After the authorized development-machine deployment update, run `node scripts/release-post-smoke.mjs --target <explicit-loopback-http-origin> --params <private-read-parameters> --output <new-private-directory>`. Parameters name `repository`, `tag`, exact `sha`, successful tag `runId`, the running App `container`, and one to eight `reads` with public `operation`, `input` and the prior canonical result `sha256`. For a bridge container, the loopback port must map directly to the App container port 8080. For a host-network container, Linux `ss` must show explicit loopback binds and expose their listener PIDs. The script checks that these PIDs belong to the Docker cgroup of the inspected container's init PID. Docker must resolve to a local Unix socket. The script pins its inspections to that socket and rejects remote endpoints. Use the reviewed published checkout and Node.js 24 or 26. The script verifies downloaded Skill checksums, invokes its bundled CLI through existing credential handling, and checks publication, running-container identity and retained read results. It never updates or resets the deployment. A failed observation requires investigation. Run an affected story when needed. Required L6 cadence and all Worker qualification cases remain unchanged. No local deployment success is implied by the script's unit fixtures.


Use `node scripts/release-tests.mjs --node-inventory` to inspect the root and recursive script Node test files and their separate full-gate host owners. Both `test:unit` and the release root shard use this selection. The shard artifact records its file list; aggregate admission rejects missing or repeated files. Newly merged files such as the Worker-environment regression enter automatically. The five Worker-update script tests each run once. Their native fixture requires Linux, the NanoHost Rust pin and its same-checkout live-inspection producer; the root lane fetches the locked Cargo inputs before the fixture compiles offline. Container-subject tests stay in their existing full host lane, and explicitly opted-in Python host fixtures remain separate. During an active CI hold, do not dispatch branch measurements. Resume after main is green and the branch includes the accepted fixes and pending release changes; each measurement must name its exact new SHA.

### Hosted Scratch Fixture

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Only the standing scratch grant for `notrucked/openkit` admits this fresh disposable Linux amd64 fixture. It replaces no real prerelease or deployment gate. Use an already published scratch prerelease P with a successful tag publication and public verification. Review and commit the control implementation C separately. Push C to the scratch-only branch `scratch/cadence-smoke/<full-C>`, register the workflow on scratch main if needed under the existing scratch-main grant, and dispatch `release-scratch-smoke.yml` on that exact branch with `control_sha=<C>`, `source_sha=<P>`, `tag=<scratch-prerelease>` and `publication_run=<successful-tag-run>`. The workflow rejects another repository, trigger, fork, source revision or control branch. Do not dispatch it from a mutable generic branch. All actions are pinned, and no fixture build or cache is used.

The workflow installs the pinned Node and pnpm tools and P's frozen-lockfile verifier dependencies without install scripts or caches. The preparation step uses only the GitHub-created job token to read publication evidence, download the published CLI and pull the published App digest. Temporary registry authentication stays outside checkouts and uploads and is deleted after the pull. The fixture process starts with a cleared environment; no job token, inherited CLI credential or engineer credential enters the App or published CLI. It creates one attempt-specific synthetic Workspace, reads its stored record before restart, observes stop/start with the same image and Data Root, and checks the unchanged expected read hash after readiness. Cleanup runs on either outcome and is checked separately, with its own observed start and end times. It refuses unowned temporary directories and foreign resource labels. Only the selected non-secret result file is uploaded. A cleanup failure is not a completed rehearsal.

After the job succeeds, use the exact reviewed control checkout and repository-read access: `node scripts/release-scratch-smoke.mjs verify --control <C> --source <P> --tag <scratch-prerelease> --publication <tag-run> --run <smoke-run> --not-before <reviewed-UTC-start> --valid-until <reviewed-UTC-end> --output <new-private-result-file>`. The verifier reads current publication and smoke attempts and successful steps from repository APIs, selects one immutable non-expired attempt artifact, and verifies the downloaded ZIP against the API digest before reading its JSON. It checks subject/control, published image and asset identities, fixed read inputs, a real normal restart, cleanup and the actual observation interval. It rechecks attempts before acceptance. Download time never refreshes evidence. Retain failed observations and measure through cleanup and local verification. This proves only the selected host-independent amd64 predicates; it proves no actual development-machine installation or retained user data, upgrade, migration, rollback, crash recovery, arm64, Worker, NanoHost, production or L6 result.

## Task Entry Index: Cut A Release

Use this repository-controlled reading order; it adds no rule.

1. Start with [AGENTS.md](../../AGENTS.md), [Release Management](legacy:docs/specs/20260829-release_management.md), this cookbook, and [Persistent Live Acceptance](persistent-live-acceptance.md).
2. Read [Contract Evolution](../core/contract-evolution.md), the [v0.2.0 in-place breaking-change decision](legacy:docs/decisions/20261129-v020_in_place_breaking_changes.md), [Testing And Verification](testing-and-verification.md), and the [Retained Format Register](legacy:docs/specs/20261017-retained_format_register.md).
3. Use the [release-notes guide](../../release-notes/README.md) and [workflow guide](../../.github/workflows/README.md) for publication mechanics, then execute the direct stable path and evidence gates in this cookbook.
