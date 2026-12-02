---
status: Accepted
implementation: Partial
kind: process
aspect: process
---
# Release Management

This specification owns product release identity, the exact composition of one release, and the path from preparation through publication, retry, verification, failure, and supersession.

## Scope

Owns:

- The product release identity and release-channel policy.
- The exact composition of one OpenKit release across independently owned artifacts.
- The authorization boundary between local preparation and external publication.
- The release lifecycle from preparation through publication, retry, verification, failure, and supersession.
- Pre-stable deployment reset disclosure and the protected-account rule for the three engineer-named deployments.

Does not own:

- Container image contents, image taxonomy, OCI labels, and GHCR naming — [Container Image Packaging](20260708-container_image_packaging.md).
- Skill package contents and host contracts — [Agent Operator Skill](20260910-agent_operator_skill.md).
- NanoHost runtime and distribution readiness — [NanoHost Runtime And Transport](20260802-nanohost_runtime_and_transport.md).
- Deployment host profiles, installed dependencies, and host-requirement verdicts — [Deployment Host Requirements](20260909-deployment_host_requirements.md).
- Test-layer semantics — [Test Strategy](20260529-test_strategy.md). npm publication, desktop packaging, and component update delivery stay with their owners. This specification owns only release-step composition. Repository visibility changes and publication credentials are outside this specification.

Core:

- [Doctrine](../core/doctrine.md)
- [Architecture](../core/architecture.md)
- [Contract Evolution](../core/contract-evolution.md)

## Release Identity And Channels

The Git tag is the sole OpenKit product release identity.

From `v0.2.0` to the 1.0 release cycle, publish stable 0.x tags directly. Reserve RC, alpha and beta releases for 1.0-class releases. The 0.1.x prerelease procedures in this specification are historical. Apply the [direct stable path](#direct-stable-path) to every new 0.x release.

Tags MUST be lowercase and match `v<major>.<minor>.<patch>` for a stable release or `v<major>.<minor>.<patch>-<pre>` for a prerelease.

Private root, app, and workspace package versions are build metadata only; they are not release identity, are not published, and MUST NOT be mass-updated or validated against the product tag.

Standing prerelease publication starts at `v0.1.0-rc.6`. The first stable release is `v0.1.0`, and only after the stable-release prerequisites below are met. This specification admits no release service, promotion database, custom registry, or compatibility channel.

A tag that builds release artifacts MUST point to a commit that has not been used by an earlier release tag, because its source-revision image tag is an immutable member of that release identity. The source-revision tag is `sha-` plus the first 12 lowercase hexadecimal characters of the source commit. A same-tag rerun MUST retain the original commit. A stable promotion tag builds nothing. It points at the commit of the prerelease it promotes. It keeps that commit's source attribution.

A prerelease publishes exact-version and source-revision image tags and creates a GitHub prerelease, but MUST NOT create or change either the GHCR `latest` tag or GitHub's Latest release pointer.

In a release cycle that uses prereleases, a stable release promotes a prerelease of a release cycle in which every catalog story passed, publishes that prerelease's immutable identities, and updates `latest` only after those bytes have passed their release smoke checks. The promoted prerelease itself passed story 2 and Worker qualification. The promotion uses that prerelease's published bytes. It does not rebuild those bytes. Stable publication stays an engineer-reserved gate.

For a stable tag that promotes a reviewed prerelease commit, derive the stable release notes from that prerelease's reviewed notes at the same source commit. Use the stable tag as the release title. Carry forward unresolved items and accepted limitations explicitly; a stable title must not imply that they are closed. This derivation changes neither the promoted source commit nor any packaged asset or image byte. It requires no rebuild or separate notes commit. Retain the exact prerelease notes source and the stable-title transformation in the existing publication evidence. The engineer-reserved stable publication gate remains required. A stable promotion retains the selected prerelease's complete attachment names, bytes and checksums, including its source-tagged manifest. The stable GitHub Release title and immutable image version tags identify the promotion; the manifest and archive provenance continue to identify the original prerelease and the same source commit. No renaming, recompression or source reassignment is permitted.

## Direct Stable Path

### Cut And Candidate Admission

Cut P from the current main head after its exact complete CI batch is green. Land the reviewed notes and compatibility assessment in publishing commit C. An ordinary notes-only C uses the release-subject guard and needs no separate pre-merge candidate gate. Changes to release code or workflows retain the existing exact-head pre-merge checks. Record P, the green run, C and the reviewed P-to-C diff. Every fix names its issue and closes it when the fix lands.

Run one complete candidate gate on C in the production repository. A complete main push, or a `release-gate` or `full` dispatch on main at C, selects the same checks. Require L0–L5 including L4 Web e2e, source preflight and deterministic manifest assertion checks, native platform construction and smoke, portable packaging, the full fresh-host NanoHost matrix, source and image security admission, registry admission, and the publication and attestation dry-run. C must have the required Worker readiness evidence. Local repeats serve diagnosis.

Build each native platform once and smoke its exact pushed digest. Build each index from those platform manifests under a candidate-only reference. Retain the repository, intended tag, C, publication-input fingerprint, run, current attempt, platform coverage and successful exact-digest smoke. The reviewed notes and compatibility assessment, candidate records, registry observation, manifest and stable tag all bind to C. A permitted registry-only retry observation binds to C and the original successful candidate attempt. It reads current immutable identity state. Missing, stale, conflicting or incomplete evidence refuses admission.

Inventory the source and all six platform digests once. COORD checks the register, sets `OPENKIT_SECURITY_FINDINGS` as a secret in the protected candidate security environment and approves its waiting job. The job uses that secret after the digests exist and refuses missing, stale or differently scoped input even if the scan reports no K/C finding. Retain the public decision and subject bindings. Apply the [release security predicates](#security-release-predicates).

For v0.2.0, candidate admission requires the [storage fitness proofs on C](#v020-storage-cutover). It does not require a disposable paired-restore report or a bound predecessor image. The exact stable v0.2.0 assessment requires `migrationFree: false` and `retainedDataCompatible: false`. Set `configurationCompatible` to its evidenced boolean and omit `forwardMigration`. Omit `previousAppImageId` and omit `recovery`; this fresh install does not add a recovery name. Bind its reviewed provenance to C and the published App digest in the manifest. Every tag refuses unknown recovery semantics and unknown assertion fields. The host helper refuses an in-place 0.1.x to v0.2.0 replacement before receipt creation and requires a fresh Data Root. That refusal does not use a paired-predecessor recovery string. Other direct stable manifests use the applicable compatible assertion case in [Machine-readable Release Manifest](#machine-readable-release-manifest) and still bind the predecessor App image. Use the same verified predecessor release, manifest and App image bytes when the GitHub API requires authenticated read access.

### Stable Tag And Verification

Before the tag, verify the engineer’s exact authorization for the stable tag, C, candidate run and current attempt. Check the approved asset set and unused tag and immutable image identities, or the explicitly permitted immutable retry. Collect and retain the complete paginated issue backlog twice. Each observation must match the same reviewed decision projection for blockers, applicability and dispositions. Unrelated labels and comment timestamps keep approval current. Missing pages, new applicable blockers or changed reviewed dispositions refuse. Rerun offline admission on current evidence immediately before pushing the tag. Inspect uncertainty before another effect.

The tag admits the successful bound candidate run and current attempt. It refuses missing or stale evidence. It has no fallback gate, fresh L0–L3 runs or rebuilt candidate. At the live boundary, verify source identity, authorization and current registry state. Sign the exact admitted index, platform and portable subjects with the actual tag’s OIDC identity. Publish the unchanged immutable images and checksum-bound assets, then read back GitHub Latest, all image aliases and immutable digests, and the full downloaded bundle. Verify signatures, provenance, archive contents and anonymous `worker-common` pull independently. An existing publication is immutable. A retry checks the original tag, C, candidate and immutable identities, and refuses a superseded or conflicting Latest. An ambiguous or defective published build requires a new patch.

### Deployment And Release Record

Deploy the verified published release to a1, exercise the golden path and real use, then deploy to dev. Admit a2 only after a1 passes and the dev step is complete. The v0.2.0 storage reset alone proceeds dev → a1 → a2 so its first fresh-root boot occurs on the disposable development host. Verify each actually running predecessor and its own cold archive at that host’s cutover. Follow the separately authorized [storage cutover](#v020-storage-cutover). Stop dependent rollout on failure. An S1 on a1 holds a2 and starts an immediate new stable patch.

Keep one release header with the stable tag, C, published source and digests, asset set, candidate proof, authorization, visibility and reviewed known issues. Record the golden path, affected catalog stories and Worker results against the verified published stable build and its exact deployment identities. Follow the existing [story actor, judge and consistency rules](20260529-l6_story_acceptance.md). Record each exercise’s scope, window, verdict, classification and private evidence alias and digest. Use the existing [Worker case procedures](../cookbooks/release.md#codex-pi-and-opencode-v2). Applicable carry-forward stories preserve the public update receipt and retained-data predicates. Host recovery evidence stays with the selected deployment.

## Release Assets

The current release bundle contains exactly these controlled assets:

| Asset | Distribution | Identity |
| --- | --- | --- |
| Catalog entries with `release: true` | GHCR | Exact version tag, version without `v`, source-revision tag, digest, and stable-only `latest` |
| Operations `openkit-ops` Skill | GitHub Release attachment | `openkit-ops-skill-<tag>.tar.gz` containing the complete `skills/openkit-ops/` tree, repository license, and reviewed `scripts/docker/app-update-helper.py` bytes from the selected release revision |
| NanoHost Distributions | GitHub Release attachments | `openkit-nanohost-<tag>-linux-amd64.tar.gz` and `openkit-nanohost-<tag>-linux-arm64.tar.gz`, each satisfying the exact target, tree, pin, installer, license, and reproducibility contract owned by the NanoHost specification |
| Portable-asset checksum | GitHub Release attachment | `SHA256SUMS` over the three attached archives and the release manifest; the manifest lists archive checksums without a self-checksum |
| Machine-readable release manifest | GitHub Release attachment | `openkit-release-<tag>.json`, bound to the source, image indexes/platforms, portable archive checksums and reviewed compatibility/recovery facts |
| Release record | GitHub Release | Tag, source commit, workflow run, image tags and digests, per-platform manifest digests, the reviewed sections `Changes since the previous candidate` and `Known issues`, automatic gate result, manual-gate disposition, and portable-asset checksum |

The operations archive MUST include the complete operations package with its definition-derived administrator executable, the repository license, the reviewed App-update helper at `scripts/docker/app-update-helper.py`, and an envelope `release-identity.json` containing the exact archived `sourceCommit` and `releaseTag`. NanoHost archives retain that same revision in their existing manifest. These build-time identities also supply retained internal-agent build labels; an uninjected local dev run records `unknown`. Its `SHA256SUMS` entry covers all these bytes. Publication verification MUST refuse a missing or non-regular helper file and require byte equality with the reviewed release checkout; archive presence or checksum equality alone does not establish this source binding. Remote MCP guide and every eligible release-operation dispatch are covered by the retirement regressions; one-time-secret procedures and Web/administrator archive transfers retain their accepted owners. New releases produce no end-user Skill archive or fallback package. Previously published immutable assets are unchanged. [Agent Operator Skill](20260910-agent_operator_skill.md) owns the installed package and [Operation Definition](20261002-operation_definition.md) owns the projection.

The release manifest has `{schemaVersion:1,repository,tag,sourceCommit,images,assets,assertions}`. Each image has `{id,image,digest,platforms:[{platform,digest}]}`; each archive has `{name,sha256}`. The reviewed assertions are `{sourceCommit,appDigest,previousAppImageId,migrationFree,configurationCompatible,retainedDataCompatible,recovery,provenance}`. The v0.2.0 fresh-install assertion omits `previousAppImageId` and `recovery`. They bind the existing compatibility and recovery assessment, not a new approval. `SHA256SUMS` covers the three archives, the manifest and the eight security SBOM attachments. The manifest's `assets` contains eleven entries: the three archives and the eight SBOM attachments. A release therefore has thirteen attachments: those eleven, the manifest and `SHA256SUMS`. Those attachment counts are the current default inventory of the closed release set. They are not a permanent invariant apart from that set.

The manifest-capable publication path requires the three archives, `openkit-release-<tag>.json`, `SHA256SUMS` and the SBOM attachments required by [Development Security](20261109-development_security.md#release-integrity). Every artifact also needs its required provenance attestation. The tag workflow attests and verifies each admitted candidate image index and platform manifest before any publisher assigns a release image tag. The existing `github-release` job generates and uploads the manifest, and `verify-release` reconstructs it from the exact source, image records, reviewed assessment and downloaded archive checksums. Its own checksum is in `SHA256SUMS`; the manifest does not contain a circular self-checksum. Releases that use prereleases follow [Publication-Path Proof](#publication-path-proof). Earlier published releases remain immutable.

GitHub-generated source archives are convenience snapshots and are not controlled release artifacts or checksum authorities.

All root, app, and workspace package manifests remain private and produce no npm assets. An npm channel stays out of scope until an admitted external consumer exists.

`test-env` remains an internal CI artifact, and the Codex-plus-Pi dogfood image remains an internal non-release artifact. Publication of that dogfood image waits until the worker-image specification's activation conditions hold.

The NanoHost owner admits exactly two distribution targets, `linux/amd64` and `linux/arm64`. Release composition MUST use both exact target-matched archives without redefining their contents, destinations, installer semantics, or readiness, and MUST bind each generated manifest to its exact target plus the host-profile id and digest owned by the deployment-host specification. Release composition adds another NanoHost platform only after its owner admits a real consumer, target, artifact, and acceptance evidence.

For release cycles that use prereleases, missing exact-product no-reboot Worker readiness (#120) holds stable promotion. Those prerelease notes state that the NanoHost archive is installable and Worker Agent execution awaits qualification.

The publishing commit carries `release-notes/<tag>.md` for the tag being published.

That file contains exactly two sections, `Changes since the previous candidate` and `Known issues`, and each section has a non-empty body.

The tag run reads that file and fails before image promotion or GitHub Release creation when the file is missing or malformed.

The published notes include both sections unchanged.

For every published release image, the notes list the index digest and the manifest digest of each catalog platform beside it.

The first stable release requires both an accepted NanoHost distribution artifact and closure of the exact-product Worker readiness gate (#120), or a later accepted product-scope decision to remove Worker Agent execution from that stable release. It also requires the update-availability diagnostic projection (#240). Candidate CI is not that projection. An exact engineer grant remains required. The first release cycle required rehearsal provenance for changed publication inputs.

## Visibility And Access

`worker-common` MUST satisfy its existing anonymous-public GHCR contract.

Other images and the GitHub Release retain the visibility configured for their owning package or repository; this specification does not silently make them public.

Before publication, the release change record MUST state the observed repository and package visibility and whether the release is private, controlled, or public.

Changing repository or package visibility is a separate explicitly authorized external effect. A release workflow may select a named GitHub environment. That selection is not proof of remote environment protection or tag rules. This specification does not require those remote settings.

## Release Exit Criterion

For direct stable, the tag admits only the single successful candidate run bound to C and its current attempt. Missing or stale evidence refuses publication. [Direct Stable Path](#stable-tag-and-verification)

### Prerelease CI

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Before the tag, the deciding check is the deterministic CI that [Test Strategy](20260529-test_strategy.md#ci-and-release-gates) assigns to the candidate and tag gates. The catalog stories are not a pre-tag gate, and a story run on an unpublished candidate is not release evidence. The pre-tag rounds over the former scenario set are removed. [L6 story reorganization](../decisions/20261012-l6_story_reorganization.md) records the reason. This criterion does not replace any other release blocker, and it does not authorize publication by itself.

### Catalog Stories

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

A release cycle is every prerelease that shares the version of the prerelease a stable release promotes. Within a release cycle, every catalog story in the [L6 catalog](20260529-l6_story_acceptance.md#catalog) passes at least once. A prerelease need not run every catalog story. Stories 1 and 2 each retain release-cycle coverage. Additionally run the affected story when installation, update behavior, or operator guidance changes. Routine prereleases update the named test deployment mechanically after publication; that update is not an L6 story. For a selected story 2 run, the operator updates from an earlier published release with its real data to the latest published prerelease. The earlier published release is the previous release or an older published release. Before `v0.1.0`, a selected reset follows Pre-Stable Deployment Reset And Protected Accounts below and the documented operator procedure. The stage manager or operator completes that reset as authorized setup before the Story 2 Actor run. Story 2 then verifies the public release disclosure, designated-account sign-in, and successful new work through public product surfaces. It claims neither predecessor-data continuity nor rollback compatibility, and an operator report replaces no helper receipt. The initial development-machine installation uses story 1. The operator chooses which prerelease runs each other catalog story. The catalog stories are not a pre-tag gate, and a story run on an unpublished candidate is not release evidence. Story 1 runs on the dedicated development machine using the public repository and published release assets, without a source checkout in use or a disposable VM. Its installation remains as that machine's OpenKit deployment. [The same-day corrections](../decisions/20261014-release_cadence_corrections.md) record this scope. Story 2 runs on the persistent deployment that carries that earlier release's real data. After the first stable release, the story 2 run that qualifies a stable promotion starts from the previous stable release. Run that persistent deployment on the previous stable release with its real data. When the test server does not already run that release, restore the persistent deployment from a cold backup. [Workspace Backup, Export, Import, And Data-Root Migration](20260704-workspace_backup_export_import.md#backup-and-restore) owns cold backup and restore. Before the first stable release, that story 2 run starts from the previous prerelease. [Story 2 From Any Earlier Release](../decisions/20261013-story_2_from_any_earlier_release.md) records why story 2 starts from an earlier published release. [Catalog story cadence](../decisions/20261012-catalog_story_cadence.md) records the reason. Story 2 replaces the exact-source image build and the container replacement over the existing Data Root. That deploy part leaves the release flow. A persistent deployment updates only to a published release. No supported exact-source update procedure exists. [Retire The Exact-Source Update Procedure](../decisions/20261013-retire_exact_source_update.md) records the reason. [App Update Delivery](20260910-app_update_delivery.md) owns the helper's release-only contract. [App update removal](../decisions/20261010-remove_app_update_exact_commit.md) records the reason.

A catalog story passes on a prerelease when a run on that prerelease passes. Within a release cycle, a catalog story's latest product verdict decides whether that story has passed for the cycle. A later run that confirms a product defect, including a known defect, cancels an earlier pass of that story in the same release cycle until a later prerelease passes it again. A run that confirms a product defect, including a known defect, means the prerelease did not pass, and the fix goes into the next prerelease. A run classified as environment failure, tool failure, inconclusive, or accepted external behaviour proves nothing about the product. That run cancels nothing. The operator may run the story again on the same prerelease, and every run is retained. A story that has not met the [L6 run-consistency rule](20260529-l6_story_acceptance.md#run-consistency) supplies no stable-promotion evidence. Runs on the same prerelease count toward that rule. This section does not restate that rule's counts.

A failing prerelease is fixed in the next prerelease. A stable release promotes a prerelease of a release cycle in which every catalog story passed, when that prerelease itself passed story 2 and Worker qualification, using that prerelease's published bytes and without a rebuild. Stable publication stays an engineer-reserved gate. Real-provider and real-worker execution stays outside automatic tag CI. The separate bounded test-deployment grant below covers its qualification workload. Publication authorization still follows Publication Authorization below.

The stage manager never retries, repairs, or approves on the actor's behalf. An approval in a story is the actor's user action through a public surface. The stage manager keeps thin shared support: parameters, the evidence directory, browser preflight, actor provisioning, evidence collection, and cleanup. [Persistent Deployment Acceptance](20260909-persistent_deployment_acceptance.md) owns attribution and evidence collection. [L6 Story Acceptance](20260529-l6_story_acceptance.md) owns adjudication.

### Worker Qualification

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

The Codex, Pi and OpenCode V2 A to D matrix is Worker qualification on the deployment updated to that published prerelease through the bounded deployment procedure. A qualification pass counts only for the prerelease on which it ran. It is not a story and not a pre-tag round. One runtime does not pass for another. A historical qualification of one architecture does not qualify a changed candidate of another architecture. A qualification case passes on a prerelease when a run on that prerelease passes. A run that confirms a product defect, including a known defect, means the prerelease did not pass, and the fix goes into the next prerelease. A run classified as environment failure, tool failure, inconclusive, or accepted external behaviour proves nothing about the product. The operator may run the case again on the same prerelease, and every run is retained. The release record retains this evidence before stable promotion. The [Release Cookbook](../cookbooks/release.md#worker-qualification) carries the matrix. Run all twelve cases after each deployment update. Run the three runtime groups concurrently within the runtime owner's admitted capacity, with A to D sequential in each group's fresh Thread. While DeepSeek stays disabled, a DeepSeek Worker selection is refused before any effect. Re-admit DeepSeek only after an upstream `@deepseek-ai/dsh` release meets the criteria in #868. Capacity refusal, Provider throttling, and unknown effects remain non-pass observations; never retry a mutation blindly. Worker-only qualification requires no browser launch because no case uses a browser deciding observation. Case A requests one attempt-specific public synthetic sentence without quotation marks, and requires its exact same-Turn completed reply, terminal success, and complete Item coverage. Wrong, stale, empty, and refusal replies remain non-pass. Cases C and D retain exact Artifact-byte, digest, and lineage predicates.

This specification owns the readiness rule. Product records remain authoritative for product results. The release record is evidence, not a new product entity, durable lifecycle, execution service, or automatic repair mechanism. Operators may vary attempt-owned names and equivalent fixtures without changing coverage or outcome criteria. Only the engineer may change catalog membership, and [L6 Story Acceptance](20260529-l6_story_acceptance.md#catalog) owns that list.

### Classification

Classify an adverse observation as a new product defect, a known defect, accepted external behaviour, an environment or tool failure, or inconclusive. A new product defect is a violation of an OpenKit-owned contract not recorded before the run began, including a new regression or a distinct failure of a known area. A known defect is linked to a record that predates the run, and recording a defect during the run does not make it known for that run. An environment or tool failure is an external prerequisite or instrument that failed independently of the product and prevents judgment. Inconclusive means required execution or deciding evidence is missing, conflicting, partial, or cannot establish whether an effect occurred. Classification never rewrites a product result or an L6 verdict. A known defect is not a successful workflow and does not waive another owner's required pass, an unresolved release blocker, or a reserved engineer decision. Unknown causation cannot be called accepted external behaviour in order to pass a story or a qualification case. Accepted external behaviour stays under the [accepted external-behaviour decision](../decisions/20261002-external_provider_behavior_accepted.md). OpenKit service stability, data correctness, and product logic remain fully owned.

Retain failed and incomplete evidence. A later run does not erase the earlier outcome. Complete retained observations may be re-adjudicated after an evidence-tool correction under Persistent Deployment Acceptance. Missing observations cannot be reconstructed into a pass. Missing, stale, or conflicting evidence leaves the result unproved. Model memory and a producer summary are insufficient. Record the exact deployed artifact identities for the components exercised. A version label alone is insufficient. Relevant configuration changes or operator repairs end the evidence attribution window under Persistent Deployment Acceptance.

The prerelease candidate workflow builds the published image bytes once, and the tag workflow promotes those exact digests. Exact-digest smoke and asset verification still verify those bytes. Those bytes are not claimed to be identical to any earlier unpublished deployment.

## Compact Release Record

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Retain one release-level header with the tag, the asset set, publication authorization, the published prerelease identity, candidate CI proof, visibility, and known-defect dispositions. Retain one row per catalog story and one row per Worker-qualification case. Each row names the subject, the published identity, the deployment digests and the time window, the verdict, the classification, and the private evidence alias and digest. In a stable release record, each row for a catalog story names the prerelease on which that story passed. That published identity may be an earlier prerelease of the release cycle.

Outcome codes are P (pass), K (known defect), E (accepted external), N (new defect), T (environment or tool failure), and I (inconclusive). Stage names and stage results are closed sets; a record with any other value is invalid. [Protocol Identifiers And Enums](20261021-protocol_identifiers_and_enums.md) owns those sets. The maintained kit generates verdicts from retained product records. An independent check is required for a non-pass row and for a row the collector cannot decide. An L6 judge remains required for a catalog story. Do not add per-pass narrative review. Complete evidence stays private under Persistent Deployment Acceptance, including attribution, deciding records, and diagnostic coverage. The public record contains no host name, private path, Thread identifier, or transcript. The compact projection never replaces that evidence and never creates a product record owner.

Generate the header and per-case rows from existing image records, qualification summaries, and reviewed authored intent through `scripts/release-record.mjs`, which reuses the existing notes producer. Retain stage start/end timestamps. Generate draft changes from accepted work and carry forward known issues for meaning review; commit the reviewed two-section input before freezing P. Do not rewrite completed evidence into P.

## Candidate CI And Tag Reuse

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

The candidate gate is a completed successful full main-push run or `workflow_dispatch` run selecting `release-gate` or `full` on exactly publishing commit P. All three selections include L4 Web e2e alongside L0-L2, L3, L5 and the other required candidate jobs. If the publishing commit differs from an earlier tested commit, it needs its own candidate gate; CI reuse never crosses commits. Ordinary deterministic checks in that gate do not require Docker.

Candidate admission requires one unambiguous successful job observation for every required gate job, including L4 Web e2e and all four Worker-image platform smoke cases; missing, skipped, failed or duplicate job observations refuse.

The L0-L2 aggregate requires every shard in the checkout-derived owner inventory. Each deterministic Vitest package runs its complete admitted coverage selection either in one shard or in disjoint file partitions. Partition admission compares unit and coverage case inventories, preserving duplicate cardinality. The aggregate requires the complete exactly-once union of selected files and cases, all successful partition reports, and merged whole-package coverage under the original package thresholds. Partial coverage does not independently satisfy a package threshold. Missing, extra, overlapping, skipped or failed partitions and missing coverage blobs refuse the gate. Independent static checks and native package suites may run in parallel without removing any command. Static checks and builds, native and catalog tests, root tests, generated CLI equality, and Python App-update regressions remain required distinct executions. Compare the actual coverage execution's file inventory with Vitest's collected file inventory: every selected file executes exactly once. Missing, duplicate, failed, cancelled or skipped shards refuse the aggregate. Cache dependencies and build outputs, never a test verdict. Restoring a build cache is optional; synchronous cache upload is not a release predicate. Exact-commit shard reuse retains the original execution reports and coverage blobs from the cited run and latest successful attempt. A reused observation without its required artifact refuses the gate.

Changes to workflows or release scripts and prerelease candidates require a successful exact-head full CI before the guarded fast-forward of main. Ordinary changes may use the engineer-authorized express landing procedure with independent review and the local gate; the complete main-push run then verifies that exact head. Main pushes share one pending concurrency group without cancelling an in-progress run. A superseded queued run provides no evidence for its skipped head. A moved branch, unsuccessful or incomplete run, or non-fast-forward update refuses the merge. Squash and rebase change P and require a new gate. The helper does not enforce other writers or change repository protection. Main still starts its deterministic release workflow; its complete-suite shards may reuse exact-SHA successful latest-attempt dispatch observations, retaining the actual run, attempt and job links. Main reuse never substitutes for complete candidate admission.

In a tag run, each complete L0-L2 shard and `L3 NanoCore e2e` first looks for a completed main-push release-gate run or qualifying `workflow_dispatch` run of the same workflow on exactly the tagged commit in which that same job succeeded in its latest attempt. When found, the tag job records the supporting run and skips its tests; otherwise it runs its tests as before. Reuse admits only `workflow_dispatch` runs or `push` runs whose branch is `main`, from the same workflow and exact tagged commit. Tag pushes, other branches, pull requests, and other events supply no reuse evidence. Reuse is decided separately for each job and establishes no other job's result. An unrelated job failure does not invalidate the selected successful job; the full successful candidate gate remains a separate pre-tag requirement.

On a prerelease tag, every other required tag job still runs: preflight and `main` membership, L5 smoke, portability, the installer gate, NanoHost builds and qualification, packaging, promotion, anonymous `worker-common` inspection, GitHub Release creation and upload, and published-release download verification. Image construction and per-platform exact-digest smoke run once in candidate CI under the candidate-image rule below; their proved digests replace tag-stage rebuilding. A stable promotion runs promotion of the already-published digests, the release pointers, GitHub Release creation, and published-release verification.

## Prerelease Candidate Images

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Candidate images are projections of one exact source commit, intended release tag and observed CI attempt; they are not a release registry, published release or deployment input. Candidate index evidence carries its own schema version 1. It is not the product release manifest. Select the intended tag from a committed unused two-section notes input before freezing P. An explicit dispatch may select one such input. With no pending input, ordinary main validation runs without candidate image publication. Before selecting P, generate and review notes; editing notes after selection creates a new P.

Build each catalog platform natively once, push its digest, smoke the registry digest, and record matching OCI source/revision/version and App identity. Worker candidate jobs retain the existing four platform smoke observation names and replace the ordinary diagnostic builds in that run. Assemble exactly those manifests into an index under a candidate-only reference. The record binds the repository, tag, P, run, latest attempt, publication-input fingerprint, complete platform set, index/platform digests, metadata and successful exact-P smoke. A completed successful exact-P candidate run must include every image's successful index job in addition to all prior candidate gates.

The tag job accepts an artifact only from the same repository and workflow, a successful completed exact-P run and its still-current attempt. It validates every binding, checks the registry index contains exactly the recorded platform digests, and promotes the recorded index unchanged. The build/smoke record proves metadata and App bytes through that immutable digest. A changed P invalidates earlier evidence even if its tree is unchanged. Missing, expired, partial, failed or contradictory evidence refuses promotion and requires inspection or a new candidate run; there is no tag-stage rebuild fallback. Fourteen-day CI artifact retention (current default) is availability, not a freshness waiver. An uncertain registry operation is inspected before any retry.

No exact-version, version-without-v, source-revision, GHCR Latest or GitHub Latest identity moves before the authorized tag push. Pre-tag admission still proves unused release identities or the admitted exact immutable retry. Tag preflight, main membership, NanoHost qualification, portable packaging, immutable reuse, Latest invariants, anonymous pull and published downloads remain required. Publication proof covers candidate construction, smoke, index assembly and their script, catalog, Dockerfile and smoke-input closure as well as the tag publication jobs. For release cycles that use prereleases, the existing scratch grant rehearses that entire changed path before real publication.

Local pre-tag admission MUST NOT need registry-read credentials. After the required candidate dependencies succeed, the workflow's read-only package job reuses their exact index and platform records, verifies the registry indexes and immutable release identities, and retains a non-secret observation artifact. It binds repository, P, intended tag, publication inputs, the original candidate run/attempt, the inspection run/attempt, and the actual inspection interval. Local admission selects the unique non-expired attempt-qualified artifact through the exact run API, retains its immutable artifact ID and record checksum, validates all bindings and complete images, and rechecks the current run attempt after download and before the tag effect. Missing, duplicate, expired, mismatched or failed evidence refuses. The inspection interval must remain inside the reviewed admission validity window; downloading it again never refreshes its time. Artifact retention grants no freshness.

An explicit `registry-admission` dispatch can refresh only these observations at the same exact P using an identified successful current candidate run. It builds and promotes nothing. This supports a fresh observation window and explicitly permitted partial-publication retries without rebuilding candidate images. Every existing image's complete immutable tag set must match its proved candidate digest; whole images may remain absent, while partial or conflicting tag sets and unknown registry results refuse. The original complete candidate gate stays required. Tag publication still performs its live immutable-state and digest checks. No private image bytes or registry credentials enter the observation artifact.

## Publication-Path Proof

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

An image publication and promotion job, GitHub Release creation and upload job, or published-release verification job is proved when an earlier real tag run executed it successfully and that job and its implementation inputs are unchanged since then. Retain the earlier tag/run, successful job evidence, and comparison establishing the unchanged job. Skipped publication jobs or non-publishing probes do not establish this proof.

A changed publication job MUST be rehearsed before the real tag in a scratch repository under a different GitHub owner. The rehearsal executes the real changed publication path while leaving the real package names, tags, and Latest pointers untouched. For prereleases, the engineer grants standing authorization for the required rehearsals only in the existing `notrucked/openkit` repository, including scratch preparation commits, unused scratch tags, prereleases and package versions needed by the publication workflow. This grant creates no new scratch owner or repository and authorizes no write to `lingkaix/openkit`, stable publication, Latest mutation, visibility change or credential expansion. Effects outside that bound remain engineer-reserved. [Standing Scratch Rehearsal Grant](../decisions/20261015-standing_scratch_rehearsal_grant.md) records the 2026-10-15 ruling. Missing or conflicting proof blocks the real tag until qualifying evidence exists; no routine different-owner rehearsal is required for an unchanged proved job. [L6 story reorganization](../decisions/20261012-l6_story_reorganization.md) records the decision and exclusions.

## Bounded Synthetic Stable Rehearsal

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

The coordinator grants one synthetic stable-promotion rehearsal only in the existing `notrucked/openkit` repository and its own packages, under the engineer's 2026-10-16 experimental-use authorization. It covers one unused synthetic stable tag on its already-published synthetic prerelease commit, its scratch GitHub Release and scratch-only Latest changes, an immutable same-tag retry and a negative retry check. Rehearsal-only fixture admission is permitted while exact-product Worker readiness (#120) and the other real first-stable prerequisites remain unmet. The [bounded rehearsal decision](../decisions/20261016-bounded_stable_promotion_rehearsal.md) records the exact scope.

The bounded synthetic rehearsal admits only the scratch repository and synthetic stable versions. The shared tag-only promotion workflow also admits production promotion under the exact engineer authorization and stable prerequisites stated below. It verifies the source prerelease's complete latest-attempt successful publication and native App smoke, source tag and commit, reviewed notes, the complete attachment set named under Release Assets, manifest assertions and all exact image/platform identities before assignment. It assigns the already-published indexes without building or packaging, copies the source attachments unchanged, derives the stable title from the reviewed prerelease notes and then repeats published-download and image verification. A complete immutable retry verifies without rewriting images or the Release; partial or conflicting stable identities, a missing or superseded Latest, changed source or unknown state refuse. A negative retry check must not damage live pointers to construct its failure.

This exception grants no stable release or Latest change in `lingkaix/openkit`, no change to the production preflight default, no new scratch owner, visibility change or credential change. The ordinary standing scratch grant remains prerelease-only. Ordinary release preflight refuses stable publication. An exact engineer grant for one tag and source commit admits production promotion of an already published prerelease. Stable eligibility stays reserved until exact-product Worker readiness (#120) is met. A successful synthetic rehearsal supplies no product stable eligibility, no real-host qualification, and no production stable release.

## Publication Authorization

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Local preparation, a green gate, a release branch, or an existing tag name does not authorize publication.

The engineer grants publication of successive `v0.1.0-rc.N` prereleases beginning with `v0.1.0-rc.6` from reviewed commits contained in `main`, using the approved controlled asset set and publication implementation, while all predicates below hold. The grant authorizes no stable release, Latest mutation, visibility change, credential expansion, destructive recovery, or alteration of an existing published identity. The grant is revocable and ends at the release-cycle boundary or a change to its approved conditions. [The release-cadence ruling](../decisions/20261014-release_cadence.md) records acceptance.

Outside the standing grant, publication needs engineer authorization for the exact tag and resulting asset set. Stable publication remains engineer-reserved.

Before tagging a prerelease, a mechanical check MUST establish all of these predicates from current retained observations:

- The unrevoked grant applies to this repository, version family, tag, and exact asset set.
- Exact publishing commit P is reviewed, contained in `main`, and has successful candidate run and required job evidence.
- The publication jobs and their implementation inputs match an approved successful real-tag baseline. Read immutable Git bytes at exact P and the proved baseline commit: hash each publication job YAML block, every script it invokes, and the current static relative-import/literal-file dependency closure. Retain the per-input Git blob identities and aggregate comparison. Self-consistent snapshot hashes alone establish no proof. Missing objects or changed bytes refuse. A changed path leaves routine authorization until reviewed and rehearsed.
- The tag and immutable image identities are unused, or an explicitly permitted same-tag retry proves the existing immutable-reuse rules.
- The blocker label exists, the backlog was initially reconciled, and current triage coverage is complete. No applicable open prerelease blocker exists; every known non-blocker has a disposition and disclosure.
- Prerelease flags are fixed, GHCR `latest` stays untouched, and GitHub Latest is not assigned.
- Evidence is available, fresh within its declared observation validity, internally consistent, and bound to P and the proposed tag. Exact-commit binding is required; no one-hour freshness cap is specified. A missing condition refuses publication.

Baseline approval and tag grammar are separate predicates. The retained grant MUST name the approved baseline kind, repository, exact tag, source commit, CI workflow path, run ID and attempt. The approval identity is an authority-bearing closed object and MUST refuse unknown fields. Observed baseline identity MUST match that approval. Its tag MUST resolve to the observed run's source commit, its event MUST be a tag push, and every required successful job execution MUST bind to that same run, attempt and source. Baseline tags use the canonical `parseVersionTag` grammar. A changed-path scratch rehearsal under the standing grant MUST use `notrucked/openkit` and a prerelease tag. An approved earlier real tag run in the production repository remains an eligible unchanged-publication baseline. Baseline eligibility does not authorize stable publication or change any other admission predicate. The [release cookbook](../cookbooks/release.md#baseline-evidence-fields) documents the offline input fields and their observation sources.

The `release-blocker` label identifies an open finding that blocks the applicable prerelease under an owning contract or engineer decision. Label absence alone proves nothing. Initially reconcile all open findings before admitting the standing grant, and retain that reconciliation. A known defect is not automatically a non-blocker. Record the owner, applicability, disposition, and disclosure for each finding; strict-risk dispositions stay engineer-reserved. The policy is prospective and does not rewrite earlier release triage.

## Pre-Stable Deployment Reset And Protected Accounts

Before the first stable release, `v0.1.0`, a change MAY reset deployment data instead of migrating it. [Contract Evolution](../core/contract-evolution.md#retained-data-continuity) owns that boundary. [Pre-Stable Data Continuity](../decisions/20261014-pre_stable_data_continuity.md) records the engineer's pre-`v0.1.0` interpretation of root AGENTS.md clauses NONNEG-001 and COMPAT-001. This reset scope follows that interpretation, not an AGENTS.md amendment.

If a release cannot read the previous release's retained data, its release record and operator procedure MUST say so. They MUST name the affected data and state whether the selected transition carries it forward or resets it. The existing published release notes MUST expose the data limitation and disposition through the release's public interface. A reset requires an explicitly authorized operator procedure for the exact deployment and data scope. Ordinary startup MUST NOT reset data. A reset does not expand the standing automated update grant, authorize a production effect, replay unknown work, or bypass predecessor fencing.

On this development machine, `a1` staging, and `a2` production, the accounts the engineer names for each deployment MUST stay registered and usable through every reset and reinstall. The operator MUST keep the account list and credentials outside the repository. The coordinator and the test agent MUST use the account the engineer designates for staging. They use it for testing, acceptance, maintenance, and other staging operations. Repository records MUST contain no personal account identifiers, email addresses, passwords, or credential locations for this list.

A reset procedure MUST preserve the registration and usable access of those accounts. Before returning the deployment to ordinary use, the operator MUST verify each designated account's registration and usability through the existing public surfaces. Evidence records the observed usability without personal account data or secrets. Missing account evidence prevents reset or reinstall completion. This rule creates no account store, default credential, private authentication path, or automatic reset mechanism.

For the identifier cutover recorded below only, the engineer accepts a staged clean candidate and same-name re-registration under new canonical User and authentication-account record IDs. Re-register the same engineer-named login identities with operator-held credentials; do not convert predecessor account data or add an old-ID reader. Verify every designated account's registration and fresh login on the candidate before switching. Verify the required administrator operation with its designated administrator account; do not expand another account's authority. Re-issue administrator tokens into operator configuration only. Keep account identifiers, credentials and credential locations outside repository evidence. This is the accepted interpretation of protected-account continuity for this cutover ([Identifier Cutover Account Preservation](../decisions/20261015-identifier_cutover_account_preservation.md) and [protected-account ruling](../decisions/20261015-p14_protected_account_reset.md)).

The same ruling grants the OpenKit identifier-reset authorization for this development machine, `a1` staging and `a2` production at once. Do not request that authorization again for the same scope. Execute one explicitly selected deployment at a time under its exact bounded operator procedure and record its separate outcome. On `a1`, navidrome, blinko, memos and Dokploy remain untouched. On `a2`, all non-OpenKit services remain untouched. Preserve unrelated host state on the development machine. The grant waives neither public incompatibility disclosure, exact candidate/data scope, current writer fencing, protected-account verification nor the coordinator's implementation/effect-stage boundary. It grants no future production reset or expansion of ordinary automated updates. Missing or contradictory required evidence stops the selected target before its next dependent effect; unknown effects retain their existing inspection and recovery rules. This contract does not itself execute a reset.

From `v0.1.0`, retained data MUST follow additive evolution or an accepted one-way migration under Contract Evolution, subject to its sole named v0.2.0 fresh-root exception. A pre-stable reset is not a data-continuity pass and does not prove rollback compatibility.

## Bounded Test Deployment Update

Publication, deployment, and qualification results remain separate. After verified publication and successful local tests, automatically update only the explicitly selected staging/test deployment under existing credential custody. The engineer identifies `a1` as staging, dogfooding, and persistent test deployment. `a2` was the earlier persistent test deployment and is now stable production; exclude it from all automation. The local x86_64 machine is dedicated development/test infrastructure. Each update and qualification invocation takes exactly one explicit SSH alias or URL target, with no default; resolve it against the retained authorized deployment binding before any effect.

The separate standing deployment grant permits migration-free, configuration-compatible updates with explicit assessed retained-data continuity and recovery eligibility, an idle maintenance preflight, the existing App prepare/preflight/start/status operations, then accepted NanoHost replacement and Worker environment preparation/activation. It permits twelve qualification Turns per updated prerelease on Codex, Pi and OpenCode V2, plus the DeepSeek pre-effect refusal check while DeepSeek stays disabled. It expands no credential scope and disposes no retained data. Stop on active work, missing assessment, incompatible configuration, unassessed migration, failed readiness, budget exhaustion, conflicting identity, or unknown effect. No automatic repair, restoration of data, or blind effect retry is admitted. Component owners retain approval, fencing, compatibility, and recovery semantics; a missing admitted operation stops that dependent stage.

Retain the exact App prepared request ID before start; inspect that ID after an uncertain handoff. The App owner retains its protected compatibility assessment; a release assertion cannot manufacture that verdict or an approval. Record App, NanoHost, and Worker outcomes and identities independently. Verify exact published platform/image/distribution identities and public reads of selected pre-existing Workspace records before and after update. Authentication metadata continuity alone does not prove Workspace continuity. NanoHost replacement preserves its own retention and predecessor-fencing obligations; Worker preparation must exercise fresh-epoch acquisition and activation, not infer success from a warm image. An unsuccessful component leaves later dependent stages unproved.

The retained `components-result.json` evidence carries independent `schemaVersion: 1` on every outcome. This marker identifies its result grammar and grants no new recovery or execution authority.

The external operator composition admits the exact positive App-first transitional assessment and current bounded grant before App effects, retains separate component results, and uses the unchanged NanoHost installer and Worker operations. Its fixed host procedure is an explicitly invoked operator tool, not a NanoCore host-control route or resident updater. Its private archive/code custody and attempted-effect evidence authorize no resume, second start or automatic restoration. The operator guide defines the currently implemented Linux/systemd posture; unsupported activation, configuration or observation prerequisites stop before interruption and retain the normal manual procedure.

### Exact Release Management Evidence Criteria For Routing

For a bounded deployment update, each admitted NanoHost observation MUST join one fresh unpredictable nonce-bound operator inspection with server-admin runtime-target observations read immediately before and after that inspection. The operator channel MUST independently authenticate the retained host binding. Both stored observations and the live coordinator MUST identify the same NanoHost identity, deployment, exact connection generation and physical Epoch. Both stored observations MUST be ready, fresh-empty and predecessor-fenced. The public physicalEpoch is a nullable stored witness, not a live host measurement. Missing or cleared evidence cannot establish readiness.

The inspection MUST measure the running NanoHost and current Epoch Gateway executable images through their live process incarnations, the installed unit payload and canonical non-secret effective unit state. It MUST bind the request nonce, boot identity, PID and process start stamp across measurement and MUST refuse a replacement or connection change during measurement. The machineIdentityDigest MUST be SHA-256 of the platform installation-identifier bytes under Deployment Host Requirements. This digest is a named exception to the canonical JSON digest in [Protocol Identifiers And Enums](20261021-protocol_identifiers_and_enums.md). Raw identifiers MUST NOT enter update evidence. The effective unit state MUST equal the independently accepted upstream replacement baseline.

The selected retained NanoHost archive MUST pass the existing release verifier against its published outer checksum and release source provenance. Evidence MUST retain archive checksum, release tag, source commit, platform and the verified NanoHost, Gateway and unit payload checksums. Each live payload measurement MUST match the corresponding verified archive payload. The archive checksum establishes supply attribution; it is not a checksum of a running executable and does not approve unit overrides. No installer receipt or product registry is required.

A same-Epoch reconnect changes connection generation and invalidates an earlier join. An explicitly new observation may establish a new join, but a failed or unknown attempt MUST NOT retry or silently refresh its evidence. Wrong nonce, replay, mismatched machine/process/payload/unit/archive/connection/Epoch, process replacement, timeout, malformed response or unavailable evidence MUST stop the dependent effect. Retain separate component outcomes and existing request IDs for inspection; no automatic retry, repair, rollback, reset or live qualification claim follows from fixture success. These observations trust the authenticated operator channel and host OS; they do not provide hardware attestation or protection from malicious host root.

## Machine-readable Release Manifest

The manifest is a projection of existing publication facts, not a release registry or migration graph. Its closed core names schema version, repository, tag, exact source commit, all release image index/platform digests, portable asset names/checksums, and explicit compatibility/recovery assertions with provenance. Readers ignore unknown optional additive fields and fail closed on unknown core semantics. Each assertion binds the candidate source and published App digest and, other than the v0.2.0 fresh install, the actual previous Docker App image ID. These identity domains are distinct; a manifest digest is not a Docker image ID. It states migration-free status, configuration and retained-data compatibility and, other than the v0.2.0 fresh install, previous-image recovery eligibility. Missing, unknown, contradictory, or unassessed facts stop unattended selection. A general compatible boolean authorizes neither migration nor rollback. Protected host assessment and component-owner observations remain required.

Generate the manifest from existing image JSON and portable checksums at publication. Commit the reviewed facts in `release-notes/<tag>.manifest.json` before freezing the publishing source. Each assessment other than the v0.2.0 fresh install names the actual `previousAppImageId` and a neutral reviewed `provenance` alias. The v0.2.0 fresh install names provenance and omits `previousAppImageId`. The producer joins the exact checkout source and published App digest. The exact v0.2.0 assertion is defined in [Direct Stable Path](#cut-and-candidate-admission). Other reviewed transitions use these cases.

- **Migration-free update.** Set `migrationFree`, `configurationCompatible` and `retainedDataCompatible` to true and `recovery` to `previous-image-compatible`.
- **Pre-stable reset.** For a disclosed [pre-stable deployment reset](#pre-stable-deployment-reset-and-protected-accounts), set `migrationFree` and `retainedDataCompatible` to false, record the reviewed `configurationCompatible` boolean and set `recovery` to `pre-stable-reset`. The declaration grants no reset authority.
- **In-place forward migration.** Set `migrationFree` to false, `configurationCompatible` and `retainedDataCompatible` to true and `recovery` to `restore-pre-update-backup`. The required `forwardMigration` object names the actual `previousTag`, a nonempty `ledgers` list of unique `{ledger, from, to}` records and `preUpdateBackupRequired: true`. Each `ledger` names one advancing NanoCore Drizzle scope (`drizzle.app`, `drizzle.core`, `drizzle.user` or `drizzle.workspace`). Its endpoints are the counts of shipped journal entries at the previous tag and candidate. Preflight compares the Git trees, verifies that each previous journal prefix is preserved, and requires the SQL changes to be exactly the corresponding appended entries. The declared list must match every advance. Its required `recoveryLimits` declares `workspaceOperationalBackup: creating-build-only`, `coldDataRootBackup: cross-release-forward-migration`, and `rollback: restore-pre-update-backup-on-previous-build`.

For an in-place forward migration, make a cold Data Root backup before updating. A Workspace operational backup restores only on the exact build that made it. Cold Data Root backups restore across releases and migrate forward on startup. After the migration runs, the previous image cannot run on the migrated Data Root. To roll back, restore the pre-update backup on the previous build.

### Prerelease Assertion Admission

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Tag preflight refuses a missing, contradictory, unknown or unassessed declaration before image promotion. The existing `pre-stable-reset` case is limited to prereleases up to `v0.1.0`. The publication job projects the admitted assertion and its source and image bindings unchanged. Stable promotion may use an admitted migration-free or forward-migration source and keeps its original assessment and recovery limits. The separate bounded deployment grant remains migration-free. Fixture facts in a synthetic rehearsal confer no product compatibility. Verify the downloaded manifest against the same published identities. An existing release remains immutable. Failure leaves the release incomplete. Retry uses the existing publication rules, and correction of published facts requires a new release.

The authorized tag push is the single workflow trigger for publication; no ordinary branch push, pull request, or local command publishes product assets.

The workflow uses only the job-scoped GitHub permissions required to read source, publish packages, and create the GitHub Release.

## Candidate, Promotion, And Idempotency

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

For a prerelease, each candidate platform build first pushes only a digest-addressed candidate with no release tag before the tag workflow. Index assembly may assign only its unambiguous candidate-only reference.

For a prerelease, candidate CI MUST smoke every exact platform digest and the tag workflow MUST verify that proof under Prerelease Candidate Images before assigning a release tag.

On a tag that builds release artifacts, promotion assigns all required release tags to the already-smoked digest without rebuilding it.

Published OCI metadata MUST be derived from the source commit and release inputs; it MUST NOT contain a workflow-run clock value that changes the image digest on retry.

Release runs are serialized across tags so two stable releases cannot race on `latest`.

For a prerelease, absence of the exact-version, version-without-`v`, and source-revision tags admits promotion of the proved exact-P candidate. Candidate construction alone admits no release identity.

On a tag that builds release artifacts, presence of all three immutable tags at the same digest admits idempotent reuse and MUST NOT rebuild, retag, or mutate the image.

On a tag that builds release artifacts, presence of only one tag, different digests, or an existing tag whose release identity cannot be proved is a conflict that fails closed.

The GitHub Release is created only after every image promotion and portable asset completes.

An existing published GitHub Release is terminal for that tag; a rerun verifies it and MUST NOT edit its notes or replace its assets.

## Failure, Retry, And Supersession

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

A build or smoke failure before promotion may leave untagged registry content, but it MUST leave no new release tag for that failed image.

A matrix or network failure after some images are promoted is a partial publication: no GitHub Release is created, already promoted tags remain immutable, and the release change record records the observed digests and failed boundary.

Retry of a partial publication uses the same tag only when every existing immutable tag set proves the expected same digest; it reuses those images and promotes only entirely absent image identities from proved exact-P candidates.

A stable same-tag rerun is admitted only while every `latest` tag still resolves to that stable release's recorded digest; a superseded stable tag or a stable publication that did not complete `latest` fails closed and requires a new stable tag on a new commit rather than moving `latest` backward.

An ambiguous, conflicting, or behaviorally defective promoted artifact is never deleted, overwritten, or repaired under the same version.

The correction is a new prerelease or patch tag, and any incorrect stable `latest` pointer is repaired only by that explicitly authorized successful stable release.

A failed or incomplete GitHub Release creation is not repaired by editing an already published release; the workflow fails for operator inspection and follows GitHub's draft recovery boundary without deleting a published release.

Restarting an authorized workflow changes no authority: the tag and current registry state are re-read before any build or promotion.

## Post-publication Verification

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

After publication, the workflow MUST verify that every exact-version image tag resolves to the digest recorded for that image.

For every active stable release run, including an admitted same-tag rerun, every `latest` image tag MUST resolve to that same digest.

For a newly promoted prerelease, the workflow MUST prove that it did not change a pre-existing `latest` digest and did not create one when none existed.

The workflow MUST log out of GHCR and inspect the exact `worker-common` digest without credentials.

The workflow MUST download every controlled GitHub Release attachment and verify `SHA256SUMS`. It MUST inspect the complete operations Skill archive, including its executable mode, entrypoint and resolvable packaged references. Run that extracted administrator CLI's local definition-derived operation discovery in the repository test image, without a NanoCore connection outside the checkout. It MUST run the same executable NanoHost release-asset verifier used before publication against both downloaded NanoHost archives, including exact tree, target and generated-manifest consistency, inner checksums, target-matched ELF identity, and a newly created contained `DESTDIR` installation. Cross-target staging makes no live NanoHost readiness claim; fresh target-matched real-host qualification is separate.

The GitHub Release prerelease state MUST agree with the tag, and its notes MUST name the source commit, workflow run, image digests, automatic gates, manual-gate disposition, visibility posture, NanoHost target and current exact-product Worker readiness status (#120), and portable-asset checksum.

## Security Release Predicates

Every release MUST attach one SBOM per image platform and NanoHost archive, covered by `SHA256SUMS`. The App image also embeds its SBOM. Every image digest, multi-platform index, NanoHost archive and `SHA256SUMS` MUST have a Sigstore-signed SLSA provenance attestation binding repository, workflow, tag and commit. These additions extend the release attachment inventory and its completeness checks.

Take available upstream fixes during the release cycle. When the scanner identifies a finding as upstream and explicitly reports no fix available, publication MUST record its advisory IDs publicly without treating the finding as clearance, a blocker, or a limit on proof validity. The current provenance check recognizes Debian packages in the scanned image's operating-system package inventory; an unverified origin does not qualify. For no-fix evidence, each grouped advisory must assert an open ecosystem range from the `introduced: "0"` sentinel for that package. A `fixed`, `last_affected`, or `limit` event in any matching range disqualifies record-only. A version list or a later open introduction alone does not prove that the installed version is in an open affected interval. Keep insufficient fix evidence unknown.

Every other K or C match or known-exploited finding MUST have a current mitigation, independently reviewed `not_affected`, or unexpired engineer-accepted record. This includes urgent findings with an available fix or unknown fix status and all first-party or unattributed urgent findings. Open or expired acceptance fails publication for a gating finding. Workflow lint MUST run in release preflight. Every third-party GitHub Action reference in a release workflow MUST be pinned to an immutable commit. Only the tag-only release job receives `id-token: write` and `attestations: write`; BuildKit provenance remains off. [Development Security](20261109-development_security.md) owns the classes, evidence, scanning and attestation predicates. This specification does not add a separate image-signature predicate.

## Pre-Stable Baseline Qualification

Select a preliminary settled-operation inventory before the final pre-stable reset.

Before the first stable release, `v0.1.0`, qualify the current fresh baseline rather than an upgrade from a previous release candidate. [Pre-Release SQL Baselines](../decisions/20261114-pre_release_sql_baselines.md) retires the previous-candidate gate and its pre-release instruments and corpora. Core and Workspace use editable SQL baselines. The [Workspace AgentSession exception](../decisions/20261114-pre_release_sql_baselines.md#workspace-agentsession-continuity) also requires an in-place upgrade test from the rc.10 Workspace baseline. Current schema, publication, integrity, failure and native-ownership tests remain required.

The [Retained Format Register](20261017-retained_format_register.md#v020-version-tag-inventory) inventories the v0.2.0 target and its predecessor evidence. Retained-data continuity and the named exception follow [Contract Evolution](../core/contract-evolution.md#retained-data-continuity). Pre-stable assessments retain their original release scope.

## v0.2.0 Storage Cutover

Storage lands on main with green CI. v0.1.1 is publication-only. The hosts stay on their installed builds until the direct stable v0.2.0 reinstall. Main holds all releases until then. Any emergency fix for v0.1.1 starts on a branch from its tag. Qualify affected pins on the exact candidate and verify that the published v0.2.0 artifacts match the candidate that passed the preinstall gates.

Before tag admission, retain two separate fitness proofs on exact C. For the schema proof, apply real Core DDL to an empty database and check the exact 24 application tables, constraints and index predicates, exempting SQLite and Drizzle metadata only. For the degraded-operation proof, remove all nonkernel SQLite files and sidecars from a stopped, initialized disposable root. Verify sign-in, Audit append/read, identical held work and outstanding input, typed degraded routes, zero unsafe effects, no empty recreation, and one successful authorized repair call with a stub Provider. Repeat with a corrupt, full or migration-failed owner and prove that independent owners continue while the kernel can commit.

Verify the owner partition against the [Server database allowlist](20260703-storage_layout_record_ownership.md#server-database-allowlist). Count the moved tables plus one supporting intent table for Server work and for Communication. Retire all reachable lookups of removed tables, including disabled and offline paths. Verify restart reconstruction of exact inputs for every enabled queue producer, including frozen ordered batches, structured delegation and recurrence. Verify held dispatch on missing payloads and absence of queue text after deletion. Exercise the baseline mismatch in both directions on disposable fixtures and the matched rollback procedure. Verify that deployment or recovery refuses a predecessor image with a v0.2.0 root. Verify stale-authority restore refusal, MOVE and matched rollback. Prove NanoHost’s nonce file, transcript and release with read-back after restart or lost ACK. Complete the real development Agents API and disposable E2B mock shape probes on the candidate's pins before freezing the common contract. Full external-adapter qualification gates later enablement. At cutover serve execution through NanoHost, keep the security trigger disabled and keep unfinished channel routes unavailable.

Before pushing the tag, retain the reviewed fresh-install assertion on C. The exact stable v0.2.0 assertion declares `migrationFree: false`, `retainedDataCompatible: false`, the evidenced `configurationCompatible` boolean, and no `forwardMigration`. It omits `previousAppImageId` and does not declare a recovery name. The helper refuses in-place replacement of a 0.1.x installation before creating a receipt and requires a fresh Data Root. That refusal does not depend on a paired-predecessor recovery string. The publication-only v0.1.1 tag supplies no recovery image. Record the fresh-root requirement under [Contract Evolution](../core/contract-evolution.md#retained-data-continuity).

Cut over one host at a time in dev → a1 → a2 order under the authorized rollout. Keep production intake closed until all pass. Before replacement, stop writers and fence remote attempts. Seal a deployment-local whole-root cold archive including committed WAL. Record the actually running predecessor image and component digests, installation and volume bindings, and protected-input recovery references. Restore into an isolated local sibling and verify deployment identity, inventory, digests and predecessor readability. Leave network paths untouched. On a2 operate only the authorized deployment units, without reboot or restarting Docker.

Verify the fresh installed build, admin sign-in, Audit, journals, owner status and NanoHost enrolment. Pair and unbind a Discord account, finish a Server Turn, and run NanoHost work that returns a nonce file and transcript. Restart and read back the results. On failure, stop the dependent rollout and new candidate admissions. Fence candidate attempts and revoke candidate credentials. Stop the candidate writers, preserve the failed bytes, and restore the matched predecessor artifacts, verified whole-root archive and protected bindings under exclusion. Verify predecessor sign-in, Audit, enrolment and useful work. Hold uncertain effects. Keep earlier accepted hosts closed to production pending disposition.

Subsequent kernel journal changes require engineer sign-off. Qualify eligible service-only updates through the [ordinary in-platform path](20260910-app_update_delivery.md#frozen-baseline-and-service-updates) with the four compared journals unchanged and normal readiness, configured NanoHost and credential checks.

## Exact-Head Pre-Merge And Release Coordination

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

The pre-merge command MUST validate the exact committed remote branch head with the complete release gate and all L0-L2 shards before an explicitly requested ordinary fast-forward to main. It MUST refuse changed source, dirty inputs, non-ancestral main, changed main, missing jobs, failed or skipped jobs, and stale attempts. No merge commit or force push may replace the tested SHA. Main-push reuse remains limited to that exact SHA and retains the execution evidence. This command controls its own writes; without repository protection it cannot prevent another writer from bypassing this process. Changing remote protection remains a separate security decision.

Release preparation MUST derive commit identities from actual Git objects, collect the complete paginated issue backlog, compare it with the previous reconciliation, retain missing and reopened issues, preserve existing known-issue text for review, and compare publication inputs with the proved baseline. The generated notes and classifications remain drafts. The human reviews meaning and dispositions before commitment and P selection. A legacy Markdown reconciliation has no observed issue metadata; its first delta MUST mark that uncertainty instead of inventing an unchanged classification. Later complete snapshots permit incremental review. A new closed issue is retained in the complete snapshot and notes facts; it needs no repeated open-issue disposition. Every authored SHA reference MUST resolve to an actual commit before admission.

The coordinator MUST collect current exact-P CI, main membership, complete issue observations, actual baseline publication and unused immutable release identities before the existing offline admission check. It MUST NOT manufacture a grant, approval, review or risk disposition. The reviewed issue snapshot hash MUST equal the observed complete snapshot. A tag effect requires a second unchanged collection and successful offline admission immediately before local tag creation and ordinary tag push. A changed observation or unknown push outcome stops for inspection. Same-tag recovery retains its existing immutable-retry rules and does not recreate the tag. Private evidence stays outside tracked files. The coordinator creates an exclusive private output directory.

Routine post-publication smoke MAY use the checksum-verified published operations CLI against an explicit development-machine loopback origin. It MUST bind that origin to the inspected running App container, verify the published tag and publication run, compare reported App source/tag and OCI index/platform identity, and run only described read-only public operations. Retained read results are compared with prior canonical result digests. Each CLI call is bounded to thirty seconds (current default). Failure or timeout produces a failed observation and invokes investigation or an affected catalog story. This smoke performs no deployment update or reset, supplies no Worker qualification, and replaces no required release-cycle or affected-change L6 story. The standalone App update command refuses. The admitted update path is the external operator composition. This smoke does not prove a first live upgrade. Evidence contains identities, result digests and times, without private operation transcripts or credentials.


## Hosted Scratch Fixture

> Applies only to prerelease and 1.0-class cycles. Direct stable uses [Direct Stable Path](#direct-stable-path).

Only for a prerelease publication-path rehearsal in the existing `notrucked/openkit` repository under the standing scratch grant, a fresh disposable App fixture MAY run on a standard GitHub-hosted Linux amd64 runner. After successful publication and verification, it MUST use the exact published index and amd64 manifest and the checksum-verified published CLI. The job MAY use its GitHub-created token with only the required repository-read and package-read permissions. It MUST NOT import engineer credentials or expand package access. Fixture authentication MUST be synthetic, private, and temporary. The fixture MUST retain the same synthetic Data Root and prior canonical public-read hash across an observed App restart. Cleanup MUST remove only attempt-owned fixture resources. Evidence MUST bind repository, tag, P, publication run and attempt, reviewed control revision, smoke run and attempt, immutable artifact identity and checksum, and actual observation times. A local verifier MUST check these bindings against repository APIs and reject missing, stale, failed, or mismatched evidence. Only the non-secret result may leave the runner. This exception grants no real-repository write, stable publication, Latest mutation, visibility change, credential expansion, or production access. It replaces no real prerelease gate, named deployment observation, update, Worker qualification, or required L6 story. The existing development-machine smoke entry point and requirements remain unchanged.

The equivalence claim is limited to host-independent Linux amd64 predicates and one selected synthetic Workspace read. A normal restart is not a crash test, and equal selected read hashes prove no complete-data, upgrade, migration, rollback, arm64, Worker, NanoHost, actual development-host or L6 result. The fixture records its prior hash before stopping the App, verifies stopped state and a changed process start time after start, and retains the same image and Data Root. Missing restart or unresolved cleanup refuses completion. The local verifier supplies the API-assigned artifact ID and archive digest after upload; a record cannot authenticate itself. It independently checks the current successful publication and smoke attempts, exact reviewed workflow/control source, asset and image identities, fixed read inputs, restart/cleanup observations and the declared observation window. A new download never refreshes that window. Failure or expired evidence requires inspection and a new authorized attempt, never a claim from old results. This exception adds no durable service, release asset or new credential.


The root unit lane and root L0-L2 shard MUST select all Node test files under `scripts/**` recursively, together with the existing root tests. A script that declares itself a container subject MUST remain in exactly one explicit full-gate host job and MUST NOT execute again in the root container. Missing, duplicated or non-full host ownership refuses the inventory. The root shard retains its selected file list, and the aggregate MUST compare it with the exact-P inventory, including cardinality. Exact-P reuse retains that same file list and the original execution citation. This includes newly merged script tests without a hand-maintained file list. The separate explicitly opted-in Python host fixtures retain their existing admission and do not become automatic deterministic tests.

When the native inspection test is selected, the root lane MUST require Linux, the live inspection producer in the same checkout, and the exact NanoHost-owned Rust pin. It MUST fetch the NanoHost manifest's locked Cargo inputs before the test's offline native fixture compilation. A restored cache alone is not proof of those prerequisites. The root lane MUST refuse a test-only producer selector; its native fixture MUST use that same checkout. Missing producer, wrong compiler, or failed locked input preparation refuses the lane before test execution. The release-shard inventory regression asserts that the archive-attribution, host-observation, update-worker-environment, operator-inspection and native-inspection test files are each collected exactly once. Production discovery remains recursive; later script tests join that inventory automatically.

## Acceptance

A first live deployment upgrade counts only after a real deployment observation. Existence of the external operator composition does not supply that observation.

## Implementation

- `../../.github/workflows/` — candidate, tag, and stable-promotion workflows
- `scripts/` — release preflight, candidate, promotion, record, notes, and asset packaging
- `scripts/host-worker-update/` — external App, NanoHost, and Worker update composition
- `containers/` — release image catalog

## Implementation Gaps

- Exact v0.2.0 storage qualification - The native owner fit, current-authority restore, paired rollback and exact host/build cutover gates await evidence - #619, #766
- Direct stable publication - The first production candidate gate and v0.2.0 storage rollout await hosted evidence - #951
- Separate image signature policy - provenance attestations, SBOMs, and the K/C gate are in force; a separate image signature policy is not - #354

## Historical First-Stable Prerequisites

v0.1.1 has been published as stable since 2026-11-20 at 17:16:45Z. [Published v0.1.1](https://github.com/lingkaix/openkit/releases/tag/v0.1.1)

- The first-stable exact-product no-reboot Worker readiness issue is closed. Direct stable still requires the Worker readiness evidence on C. [#120](https://github.com/lingkaix/openkit/issues/120)
- The first-stable update-availability diagnostic projection issue is closed. [#240](https://github.com/lingkaix/openkit/issues/240)

## Decisions

- [Control Kernel And Service Storage](../decisions/20261120-control_kernel_and_service_storage.md)

- [L6 story reorganization](../decisions/20261012-l6_story_reorganization.md)
- [Release cadence corrections](../decisions/20261014-release_cadence_corrections.md)
- [Release cadence](../decisions/20261014-release_cadence.md)
- [Catalog story cadence](../decisions/20261012-catalog_story_cadence.md)
- [Story 2 from any earlier release](../decisions/20261013-story_2_from_any_earlier_release.md)
- [Retire the exact-source update](../decisions/20261013-retire_exact_source_update.md)
- [App update removal](../decisions/20261010-remove_app_update_exact_commit.md)
- [Accepted external behaviour](../decisions/20261002-external_provider_behavior_accepted.md)
- [Standing scratch rehearsal grant](../decisions/20261015-standing_scratch_rehearsal_grant.md)
- [Bounded stable promotion rehearsal](../decisions/20261016-bounded_stable_promotion_rehearsal.md)
- [Pre-stable data continuity](../decisions/20261014-pre_stable_data_continuity.md)
- [Identifier cutover account preservation](../decisions/20261015-identifier_cutover_account_preservation.md)
- [Protected-account reset](../decisions/20261015-p14_protected_account_reset.md)
- [Pre-release SQL baselines](../decisions/20261114-pre_release_sql_baselines.md)
- [First release lifecycle and verification scope](../decisions/20261005-first_release_lifecycle_and_verification_scope.md)
