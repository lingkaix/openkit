---
status: Accepted
implementation: Partial
kind: process
aspect: process
---
# Persistent Deployment Acceptance

## Owns

This specification owns ordinary functional acceptance on a persistent internal OpenKit deployment: the composition of in-product work and external remote-MCP use, attempt attribution and isolation, reusable execution support, evidence collection, benchmark reports as ordinary files or Artifacts, diagnosis-to-repair handoff, and the initial observable completion predicates.

## Does Not Own

It does not create a test service, evaluation database, Agent runtime, scheduler, durable attempt record, automatic repair loop, or release gate. Existing work, Artifact, Evidence, Audit, Usage, authorization, deployment and release owners retain their semantics. Cold-start, installation, interruption, destructive recovery and NanoHost containment qualification retain their own fixtures and strict proofs. Customer autonomous maintenance and a co-deployed coding Agent are excluded.

## Core References

- `docs/core/architecture.md`
- `docs/core/work-model.md`
- `docs/core/evidence.md`
- `docs/core/policy.md`
- `docs/core/storage.md`

## Related Docs

- `docs/specs/20260529-l6_story_acceptance.md`
- `docs/specs/20260529-test_strategy.md`
- `docs/specs/20261002-remote_mcp_interface.md`
- `docs/specs/20260731-operational_telemetry_standardization.md`
- `docs/specs/20260703-audit_usage_evidence_records.md`
- `docs/specs/20260829-release_management.md`
- `docs/specs/20260909-deployment_host_requirements.md`
- `docs/roles/test-author.md`
- `tests/support/host/AGENTS.md`

## Summary

Reuse one authorized deployed product for real Task execution and external remote-MCP acceptance, with independent result evidence and separate operator diagnosis.

## Decision

Ordinary functional acceptance reuses an explicitly authorized persistent internal deployment. A new change plan does not require a new host, Data Root, login, Provider account or product installation. Upgrade the deployment through its existing deployment procedure when the target product changes; keep the product build fixed during an attempt. New scenario state is normally a dedicated Workspace or Thread, not a new deployment. Do not certify unexecuted work or close another plan merely because it shares the tested build.

Two complementary paths are admitted. In-product execution submits actual tasks or benchmark workloads to normal Task or Goal Mode and observes the resulting Items, Artifacts, Usage and Evidence. External execution uses a MCP-capable desktop Agent through the same public NanoCore contracts, with separately authorized browser or SSH tools for the user's chosen surface and operator diagnosis. Both use the same installed product and record owners. Internal execution does not require a new evaluation role or a Worker with administrative access to NanoCore.

This specification reduces repeated environment construction so that feature work can obtain its own real acceptance. Its operating premise is that Agent implementation is fast while environment preparation, evidence acquisition and trustworthy adjudication dominate recent acceptance effort. The intended improvement is less repeated preparation and reconstructive scripting, not less reliable proof. A persistent deployment is neither a clean-install proof nor a safe place for every destructive test.

## Environment And Authority

The operator selects the deployment and grants access through existing authentication and host tooling. No repository default names a private host, credential path, token or SSH trust override. An SSH alias is supplied explicitly; normal host-key checking remains enabled. Deployments serving unrelated users are not implicitly admitted by this contract.

The selected deployment may retain its current protected access credentials, Provider subscriptions and test data across attempts. Check current authority and availability before use; historical evidence is never a credential source. Attempt-created tokens, fixtures and temporary files remain owned by that attempt and are removed when no longer required. Durable deployment credentials are not removed as test cleanup. No secret value enters prompts, transcripts, reports or retained evidence; secure stores and existing credential-mediated public operations remain the delivery mechanisms.

The existing deployment resource owner remains responsible for concurrent work. An attempt records a fixed build and relevant configuration observations; upgrades or relevant operator repairs terminate its attribution window. A materially changed environment requires a fresh attempt, not continuation under the old label. The stage manager coordinates a maintenance window for deployment changes and checks active work before restart. Shared-instance permission does not authorize changes to unrelated services, networks or containers.

Cold or destructive proofs explicitly select their own isolated fixture. Reusing a persistent instance cannot prove fresh-install behavior, interruption recovery or absence of interference on a host it did not observe. Those tests continue under their owning specifications; ordinary live acceptance does not invoke their teardown.

## Release Update And Qualification Projection

The current staging and persistent test server is `a1`. `a2` was the earlier persistent test deployment and is now stable production, excluded from automation. Story 1 installs on the dedicated development machine from public repository and release assets without a source checkout in use or a disposable VM. That installation remains as the machine's OpenKit deployment. [Release Management](20260829-release_management.md#catalog-stories) owns this release scope.

[Release Management](20260829-release_management.md#bounded-test-deployment-update) owns the separate standing deployment and Provider-workload grant. Supply one explicit authorized target with no default. Preserve separate App, NanoHost, Worker, and qualification results and exact component identities. For a carry-forward update, public reads of selected retained Workspace records establish content continuity separately from authentication metadata. A disclosed explicit pre-stable reset follows Release Management and ends prior attribution windows. Acceptance then verifies the required accounts and new work without claiming predecessor-data continuity. Unknown effects require inspection without replay. Each update ends prior attribution windows; each qualification starts a fresh pinned window. The pre-`v0.1.0` scope follows the engineer's interpretation of NONNEG-001 and COMPAT-001 in [Pre-Stable Data Continuity](../decisions/20261014-pre_stable_data_continuity.md).

The maintained kit runs twelve Worker cases after each deployment update, with concurrent runtime groups and sequential A to D within each Thread, and checks that a DeepSeek Worker selection is refused before any effect while DeepSeek stays disabled. A Worker-only preparation has no browser prerequisite. Non-pass and undecidable rows require independent checks. This mechanical qualification supplies no L6 actor or judge verdict.

## Named Storage Cutover Acceptance

The one-time [v0.2.0 Storage Cutover](20260829-release_management.md#v020-storage-cutover) uses a separately authorized fresh root and exact release evidence. Ordinary persistent acceptance continues to use the existing selected deployment. Retain the two exact-C fitness results and the reviewed fresh-install assessment in candidate admission, without the disposable paired-restore proof. Retain the NanoHost return-and-release result, current-authority restore and approved external shape probes before starting the host sequence. External adapters qualify separately for enablement.

Observe dev, a1 and a2 serially with production intake closed. At each host’s cutover, after stopping writers and fencing attempts, capture the actually running predecessor and its matching local cold archive. Verify the isolated restore before replacement. Record the exact host and build, baseline identity, status of each owner, successful admin sign-in, kernel Audit read/write and authorised NanoHost enrolment. Pair and unbind, finish a Server Turn and retain a verified NanoHost nonce file and transcript. Restart and read back the same evidence. Prove typed refusal on disabled or unfinished routes. If any host fails, stop the dependent rollout and follow paired rollback. Hold any uncertain effects and keep previously accepted hosts closed. Use deployment-local paths and restrict a2 action to the authorized units without reboot or Docker restart.

## Test Scope And Default Placement

These modes primarily host L6 Stories and Agent task/benchmark suites representing real user goals and full product flows. They are the default for ordinary L6 execution, not a new home for all L1-L5 checks and not a requirement that the Actor run inside the product. A story selects a dedicated environment only for an explicit condition the persistent deployment cannot witness. The existing L6 admission and repeated-run rules remain applicable; one successful Task proves that execution seam, not automatic admission of a new story.

## Execution And Evidence

An attempt is an execution observation, not a new product entity. It has no durable product authority, table or dedicated lifecycle record; its report follows the existing Artifact or evidence owner. Reuse the existing story document for L6, ordinary Task/Goal inputs for workloads, and Artifact or change-record evidence for the resulting report. An external attempt retains local evidence even if NanoCore becomes unavailable. Record the target build or deployed artifact digest, start/end times, entry surface, relevant non-secret configuration identity, input/story revision, Workspace/Thread/Turn identifiers, and observed outcome. A configured version string alone is not an exact-build proof: obtain the deployed artifact identity through the release/deployment owner, or report it unavailable.

Collect user-visible responses and the minimum named product records that decide the expected outcomes. Use existing public read operations for Thread/Turn/Item state, Artifact, EvidenceBundle, Audit and Usage; preserve returned pagination or incomplete coverage rather than treating a partial read as complete. Fetch sensitive content only under the requesting user's current source authority. A currently usable administrator credential is that authority for another user's private conversation under the administrator eligibility rule in [Core Policy](../core/policy.md). Correlation values select records and never grant access.

Operational telemetry supplements those records with process and request diagnostics; it never supplies missing product truth. Its absence is reported separately. No complete raw database export, full transcript, blanket environment dump or private host filesystem scan is required by default. SSH can establish an authorized diagnostic fact but cannot become a hidden product success oracle; a recurring missing product observation returns to its owning interface.

Reusable setup, public-client invocation, evidence collection and deterministic comparison helpers may be maintained in existing support locations when repeated use demonstrates the need. They do not prescribe an L6 Actor's trajectory, create private authentication or transport, or manage a second workflow. The L6 owner controls Actor/Judge isolation and product classifications. Infrastructure support exposes errors and partial evidence; it must not discard a deciding exception into a bare FAIL. A maintained parameterized round kit may collect public evidence and generate a compact report from retained product records without per-pass narrative review. It does not decide an L6 verdict. Independent checks are required for non-pass rows and rows the kit cannot decide. The L6 owner's actor and judge isolation and story-owned independent proof remain binding. The kit creates no private authentication and does not prescribe the actor's trajectory. Complete attempt evidence, attribution, coverage, failures and cleanup observations stay retained privately; compact reporting removes no evidence obligation. [Release Management](20260829-release_management.md#compact-release-record) owns the release projection, and [Persistent Live Acceptance](../cookbooks/persistent-live-acceptance.md#maintained-round-kit) describes the operator kit contract.

If an attempt fails, retain sufficient redacted evidence to diagnose or re-adjudicate it. Fixing a collector or judge over the same retained complete observations may permit a new adjudication without repeating product work. If required observations are absent, the result remains inconclusive; do not synthesize them or infer a pass. Product mutation or operator repair requires a new execution before claiming the repaired behavior works. Cleanup failure is a separate observation.

## Benchmark Composition

A benchmark is a selected set of ordinary authorized workloads with predeclared outcome checks. It runs through the existing Task/Goal and Worker substrate; no EvalTask, suite service, Judge runner or separate queue is introduced. Its dataset and report are ordinary files/Artifacts under their existing owners. Held-back answers never enter candidate context. External side effects and Provider consumption require the same current grants as ordinary work.

Reports distinguish functional outcome, output quality, elapsed time, attributable Usage and interaction friction. Preserve model/Provider configuration, dataset/check revision, product build, budget and sample count before comparing results. Missing or incomparable observations remain unavailable; a single faster nondeterministic run is not proof of improvement. A benchmark score neither changes an L6 verdict nor automatically promotes a Skill, merges code or authorizes deployment.

## Diagnosis And Repair

An Agent may inspect admitted records, classify product, environment, tool or evidence failures, and create an ordinary repair Task. Reuse existing tasks to associate repeated occurrences when known; no per-log repair dispatch, polling Agent daemon or autonomous PR merge is introduced. A Worker changes code only in its authorized repository environment. A confirmed product defect follows the L6 reduction rule. Rerun the story after deployment when its end-to-end risk remains.

The desktop Agent's SSH authority is separate from the remote MCP product channel. Host tools may inspect or change only the engineer-authorized deployment scope. During the Actor's product flow they cannot seed hidden success, edit product databases, bypass approvals or repair the system and retain the original pass claim. Installation and diagnosis procedures are packaged in the separately owned `openkit-ops` Skill and relevant developer cookbooks; remote MCP and Web supply ordinary product use, and the operations package includes the administrator CLI. Explicit administrator-directed App/Web updates follow `20260910-app_update_delivery.md`, including its process-independent host receipt; this is not the excluded autonomous repair loop.

PR publication, merge and deployment use their existing owners and explicit task authorization. Unknown external outcomes require inspection; retries cannot blindly repeat an external effect. Normal service supervision handles process liveness. No internal role is responsible for repairing a NanoCore process that cannot execute that role.

## Initial Acceptance

- One exact updated build runs on the authorized persistent host using its existing protected Provider subscription configuration.
- One real Task or small benchmark workload executes inside OpenKit; its actual terminal product state and meaningful output are observed through public records. Merely receiving a submitted Turn is insufficient.
- An independent external Agent connects through remote MCP guide and tools and completes an admitted user intent on that same deployment without a prescribed call sequence or private database mutation.
- Another authorized reader can locate the named records and explain both results; a negative/absent outcome is not converted into success by optional telemetry or a producer report.
- Both attempts retain attribution and survive as evidence without rebuilding or deleting the deployment between them. Attempt fixtures can be identified independently of pre-existing data.
- Process/request diagnostics can be inspected without content or credential disclosure; optional telemetry failure does not change product outcomes.
- A later engineer can repeat the procedure from the maintained cookbook and remote MCP connection guidance, supplying the deployment access and goal, without reconstructing authentication, transport or deployment scripts.

## Implementation Status

The historical external-Skill observations below retain their original build and channel attribution. The current acceptance channel is remote MCP; these retained observations do not prove the new channel's live-client acceptance.

Existing public operations, Task/Goal execution and evidence producers remain the substrate. The implementation adds the NanoHost runtime-target Skill/Core Client read, refreshed packaged Skill guidance, process diagnostics and optional HTTP telemetry. The bounded two-path composition is implemented and verified on one persistent deployment. Independently judged external Skill use, unchanged-story repeated-run admission and Collector outage/recovery retain their original fixed-build attribution; subsequent App updates do not relabel those observations.

On that same deployment, a later exact-commit App/Web update completes through the public packaged Skill, and an actual Web-directed Worker Task completes with a meaningful CONTRIBUTING-only diff Artifact. Independent exact-base patch/whitespace verification passes; the existing Web action resolves its durable Workspace Sync Review as rejected without applying the test change. The independent external verification report is imported through the existing Artifact interface and visible in the Task. Retained runtime evidence reconciles all seven Gateway calls in that Worker Turn. This proves the bounded composition, not a new internal judge service, a benchmark comparison, release publication, merge, destructive recovery or every Provider's Worker path. Other roadmap plans retain their individual acceptance obligations.

The exact-commit update above is historical evidence for the formerly supported product update mode. It does not establish acceptance of the current release-only update helper. The release flow uses the bounded automatic deployment procedure and built-in update tools under [Release Management](20260829-release_management.md#bounded-test-deployment-update). Its automatic App update step is not executable yet: `scripts/release-update-app.mjs` validates its inputs and then refuses, because the exact live platform identity adapter is pending; Release Management also lists the complete component update sequence and the first preflight-less upgrade as unresolved. Catalog stories 1 and 2 run at cycle/change cadence. In the 0.1 prerelease promotion process, story 2 ran on the selected prerelease. Release Management owns the direct-stable gates. A persistent deployment updates only to a published release. No supported exact-source update procedure exists. [The update-mode removal decision](../decisions/20261010-remove_app_update_exact_commit.md) records why the helper is release-only. [Retire The Exact-Source Update Procedure](../decisions/20261013-retire_exact_source_update.md) records this retirement.

## Implementation Gaps

- Exact v0.2.0 fresh-root host acceptance - The serial per-host verification, owner fitness gates and paired rollback rehearsal await the selected release candidate - #619, #766

## Decisions

- [Control Kernel And Service Storage](../decisions/20261120-control_kernel_and_service_storage.md)
