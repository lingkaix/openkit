---
status: Accepted
date: "2026-12-05"
decider: Engineer, rulings ENG-RULES-ROOT-1205, ENG-INTENT-HANDLES-1205, ENG-DOC-TYPES-1205, ENG-AUDITOR-V2-1205, ENG-EIGHT-CONFIRM-1205, and ENG-TRUTH-MODEL-TRIAL-1205; review-round-2 fixes accepted by the Supervisor ruling REV-GOV-R2-ACCEPT
---
# Rules Root And Role Rule Rows

## Decision

Question: where do the operating rules of this repository live once the engineering doctrine holds intent only, and which governance documents remain?

Level: L2. The engineer decided it through the six rulings named in the metadata. Criteria: doctrine D-P2, D-P6, D-P9, D-P11, D-P12, and the sections Who Controls What and How Intent Flows Down. Premises: none registered; the premise register is not built yet.

Choice:

- [The engineering doctrine](../engineering-doctrine.md) is version 2 and holds intent only: premises, principles D-P1 to D-P18, ranked trade-offs, non-goals, control boundaries, and intent flow. Its `[PROPOSAL]` marks stay until the engineer settles them.
- [Root `AGENTS.md`](../../AGENTS.md) holds every simple rule that every agent follows, as rule rows with an ID, the rule, its enforcer, and its trace to a handle. The role contracts under [`docs/roles/`](../roles/README.md) hold role details in the same form. The coordinator contract is new, and the auditor contract is version 2.
- Six governance files are deleted: docs/change-execution.md, docs/change-execution-rationale.md, docs/writing.md, docs/agent-harnesses.md, docs/documentation-model.md, and docs/verification-instruments.md. Each live clause moved to root `AGENTS.md`, a role contract, a subdirectory `AGENTS.md`, or an existing check; obsolete clauses are dropped under ENG-DOC-TYPES-1205 and ENG-AUDITOR-V2-1205. Their text and reasons stay in Git history at commit `41f19f181`.
- Root `AGENTS.md` section DM owns the document families and types. The `governance` document type is removed; an audit record links a specification, root `AGENTS.md`, or a role contract as its owner.
- The platform guides lose their `## Owns` and `## Judgments` markers. Their binding toolchain rules are root rules TC-1 to TC-6, V-10, and Q-7; their procedures stay in the guides; their judgments are carried in the Reason section of this record with their basis and revisit conditions.
- New subdirectory rules: `tests/support/host/AGENTS.md` holds the real-use host rules HM-1 to HM-13, and `skills/AGENTS.md` holds the operator-reference rules. Other subdirectory `AGENTS.md` files keep only path rules.
- The three prose-presence tests are retired; `tests/agents-rules-structure.test.mjs` checks the structure of the rule files.
- Specifications, Core, and change records stay as they are (DM-8). Their local rule files stay as transitional files until migration units M2 and M5 land. Each accepted specification clause stays binding until its reviewed successor lands or the engineer retires it (H-1, H-9, DM-8).
- Review round 2 (findings 1 to 11, ruling REV-GOV-R2-ACCEPT) tightens the landed rules without a change of direction. An accepted requirement and its implementation gap are carried separately. The repair input refers to P-10, and the auditor reads within its existing grant. The runtime credential and default-CI guards stay with the host and workflow owners until a check rejects the wrong case. A close cites the run record for identity and keeps cleanup open until its end state is shown. An agent-initiated challenge gets a Consultant check, and dissent is carried to the decider. The coordinator appends an attributed audit response, and adopted findings link one issue. The rebuild probe uses the maintained boundary artifacts. P-7a reads relevant Stories, and T-5 names each term's owner. Until a check exists, the P-30 manual reviewer covers brief lint and repeated violations. R-3 also reads older Affected Owners sections.

## Reason

Agents act on the rules they load, and the old split spread one rule over several files with no single owner. Rule rows give each rule one home, a named enforcer, and a trace to intent, so a sweep can find rules without a trace or a check (P-25). Reasons and history belong in decision records and Git, not beside the rules (D-P9). A test that only asserts that prose exists checks no behavior (ruling B9 of the 2026-12-05 review), so a structural check replaces those tests.

Discussion: the engineer sessions of 2026-12-04 and 2026-12-05 and the review rulings of round 1; these records are kept outside this repository.

### Toolchain Judgments

Carried unchanged from `docs/toolchain.md`.

#### One Default Path Beats Per-Package Choice

The repository picks one JS/TS toolchain and applies it everywhere, accepting a worse fit for individual packages in exchange for one thing an agent has to learn and one place a version is pinned. Breadth of tool choice is deliberately traded away.

Rests on: a small team with agents doing most routine work, where the cost of a wrong guess about which tool a package uses exceeds the cost of a suboptimal tool; and a repository still small enough that no package has an established conflicting need.

Overturned by: a package whose real requirements the default path cannot meet without workarounds that are themselves harder to learn than a second toolchain would be. One such package retires the premise for that scope, through the cookbook-driven route below rather than by silently diverging.

#### Correct By Default Beats Correct By Discipline

A toolchain obligation that every caller must remember at every command is treated as a defect in the environment rather than as a discipline problem. The repository makes the pinned toolchain resolvable as bare commands and forbids a per-command wrapper prefix, accepting a one-time `PATH` obligation in exchange for removing a step that can be skipped.

Rests on: agents performing most routine work through non-interactive shells, where shell-activation hooks never load; and a wrapper prefix being a no-op whenever the toolchain is already resolvable, so the rule cannot teach itself through ordinary failure. It is silently optional most of the time and silently wrong the rest, which selects for exactly the habit of dropping it. Its observed failure mode is also the expensive one: not a rejected command, but a command that succeeds against an unpinned runtime.

Overturned by: a supported environment where the pinned toolchain cannot be placed on `PATH`, which would make the prefix load-bearing rather than ceremonial. Bootstrap is that case in miniature and is the single documented exception.

#### Capability Is Discovered, Not Declared

No document enumerates the capabilities an ordinary deterministic check requires, because that list is unbounded and would always sit one failure behind reality. What is fixed instead is the disposition of the unknown: a check that meets an environment it cannot run in fails, and a skip is reachable only from an opt-in decided before the run. The environment is then free to vary — a developer host provisioned by mise, CI inside the repository image, and a Worker Agent sandbox are all permitted hosts for the same check — because an insufficient one announces itself instead of quietly passing. When two permitted environments disagree about the same check, both results stand and the disagreement is itself the finding.

Rests on: the observed failure mode being a disposition defect rather than an enumeration failure. `EPERM` answered by a per-test skip converts absent coverage into a passing gate, and no predicted capability list would have prevented it, while the rule that does prevent it is one sentence long. It also rests on the before-run rule. A skip is a platform predicate or a declared environment opt-in. `scripts/validate-test-governance.mjs` checks that rule. A runtime-error-conditional skip is not that rule.

Supersedes: The Environment Declares Capability, Not The Host, whose own overturning condition arrived from inside the product rather than from a developer machine, because a Worker Agent sandbox is a supported development environment that cannot run a container. What survives from it is the failure mode above and the refusal to let a host silently decide coverage. What does not survive is the inference that one mandatory image is the only way to enforce that; the image enforced the rule by removing the variance rather than by detecting a violation, which is why it also removed environments the repository now has to support.

Overturned by: an observed case where a check passes in one permitted environment and fails in another for a reason that is neither the code under test nor a recorded difference between the environments. That would mean variance is no longer attributable, and the repository would owe the enumeration this judgment declines to write.

#### Optional Stacks Stay Optional Until A Real Need Lands

Python, Go, Rust, and Zig are supported as opt-in paths rather than provisioned in advance, because an unused stack still costs version pinning, CI time, and agent context.

Rests on: cookbooks being able to add a stack when one is needed, and keeping unused stacks out of the root default toolchain.

Overturned by: accepted work that requires one of them, at which point that stack joins the default path for its scope. Rust is that case in two scopes. NanoHost pins its compiler in `apps/nanohost/mise.toml`. The Retrieval Kernel pins its compiler in `packages/retrieval-kernel/mise.toml`. `containers/test-env/Dockerfile` and `containers/app/Dockerfile` mirror those pins. A compiler change updates the selected scope and every consuming mirror together, rebuilds the affected images, and uses that scope's mise pin for native builds. Each scope keeps its own pin.

### Deployment Judgments

Carried unchanged from `docs/deployment.md`.

#### The Deployment Target Is One Small Team, Not A Fleet

OpenKit is optimized for one small team, typically under ten people, running the single-process profile that `docs/specs/20260703-durable_scheduler_design.md#scale-limits` states rather than a fleet.

The team-size statement is a design and verification profile, not a hard authorization or membership limit. Nothing enforces a user count: no admission check, policy rule, seat record, license, or configuration value derives from it, and exceeding it produces no error. What it does is decide where effort goes — one writer instead of coordination, one configured target instead of scheduling policy, inspectable interruption instead of transparent recovery — and which shapes verification is expected to prove.

Rests on: the current internal-development posture, in which the product is dogfooded by its own small team; one writer for the data root; and the authored active-Turn bound in `packages/worker-protocol/src/harness-control.ts`, which `packages/config-schema/src/server.ts` can override. Saturation of that bound is observed contention. Membership and resource headroom stay separate from admission. The enforceable counts inside that shape are contracts owned by that specification, not consequences of this premise, so they are cited here rather than repeated.

Overturned by: sustained contention observed in real use — work saturating the authored active-Turn bound, writer-lock waits or failures under ordinary load, or a deployment whose membership makes the single-writer data root the binding constraint. Any of those retires the premise. The observation alone authorizes nothing; `docs/core/doctrine.md` states what an accepted current design has to supply before implementation, configuration, or test obligations may follow a replacement profile.

#### The Initial Combined Deployment Recommendation Is 2 Cores, 8 GiB, And 30 GiB

For the initial combined small-deployment shape, begin with at least 2 available logical CPU cores, 8 GiB of available memory, and 30 GiB of available persistent storage before deployment images and Workspace data. This is an empirical operating recommendation, not a hard minimum, admission rule, reservation, per-process allocation, or capacity promise. Actual images, build cache, Workspace data, and operating-system use may require more. A split NanoCore and NanoHost deployment does not divide or duplicate these numbers because no independent per-role recommendation is qualified yet; `docs/specs/20260909-deployment_host_requirements.md` owns the resulting check semantics.

Rests on: the current small-team profile, the combined application-image plus NanoHost topology, and empirical headroom needed to run that stack while retaining inspectable local state.

Overturned by: repeatable measurements from representative current workloads showing that this envelope either cannot satisfy owned readiness and latency bounds or materially overstates the resources needed. A replacement recommendation requires those measurements and does not change any hard runtime or scheduling contract by itself.

### App API Judgments

Carried unchanged from `docs/app-api.md`.

#### The App API Is A Replaceable Product Projection, Not A Public API

The App API exists to serve this repository's own Web UI and administrator CLI within one release, so it is optimized for reducing round trips and matching product workflows rather than for external stability.

Rests on: every first-party consumer shipping in the same release as the server, per `docs/core/contract-evolution.md`; root `AGENTS.md` DA-1, which places compatibility obligations on retained data rather than on release-coupled APIs; and no third-party integrator depending on these endpoints today.

Overturned by: a consumer that ships on its own schedule — a published SDK, a customer integration, or a partner surface. At that point the release-coupled premise fails, and versioning and deprecation become contract questions for `docs/core/contract-evolution.md` rather than preferences stated here.

#### Core Stability Outranks App API Convenience

When a product need could be met either by extending the Core protocol or by adding an App API projection over existing Core records, the projection is preferred, because Core semantics are the expensive thing to change and the App API is the cheap one.

Rests on: Core being the shared model behind every deployment shape, and App API payloads being replaceable within a release.

Overturned by: a product need that repeatedly forces projections to reconstruct state Core does not record. Recurring reconstruction is evidence that Core is missing a concept, and the answer is then a Core change rather than another projection.

### Glossary Judgments

Carried unchanged from `docs/glossary.md`.

- Naming a classic concept triggers the behavior an agent already knows more reliably than describing it, so classic terms are preferred and are named in role contracts where the behavior happens. Rests on: the engineer's observation of agent behavior during the 2026-09-23 discussion. Overturned by: trials in which named leading words show no effect on the behavior they name.
- A coined term that triggers no prior knowledge costs every reader a definition, so a coined term remains only when no classic term or plain phrase says the same thing. Rests on: measured misreadings of coined and overloaded terms in September 2026. Overturned by: a coined term that is never misread after its definition lands.

## Rejected Alternatives

- Keep separate rule files for writing, verification, change execution, and harnesses. Rejected by ENG-RULES-ROOT-1205: rules go to root `AGENTS.md` and role details go to role files.
- Keep a `governance` document type for root `AGENTS.md`. Rejected because the file is outside `docs/` and DM-9 requires the type set, validator, field module, and index generator to change together.
- Keep the prose-presence tests. Rejected because they assert that text exists, not that a behavior holds.
- Delete the local rule files of the specification and change-record directories now. Rejected because DM-8 keeps those directories until their migration units land, and each source clause stays until its successor lands.
- Drop the guide judgments with their markers. Rejected because a live judgment keeps its basis and its revisit condition.

## Revisit When

- The ablation evaluation shows that a judgment rule has no effect (P-26), or a planned check lands and fails on a real miss (P-30).
- Migration unit M2 or M5 lands; then the transitional local rule files of the specification and change-record directories are retired.
- A carried judgment meets its own overturning observation.

## Affected Owners

- `docs/engineering-doctrine.md`: replaced by version 2.
- `AGENTS.md`: replaced by rule rows R-1 to R-4, H-1 to H-9, S-1 to S-6, DA-1 to DA-4, W-1 to W-12, Q-1 to Q-7, V-1 to V-10, T-1 to T-7, DM-1, DM-2, DM-4, DM-7 to DM-10, K-1 to K-3, TC-1 to TC-6, P-1, P-2, P-4 to P-7, P-7a to P-7f, P-9 to P-20, P-25, P-26, P-28 to P-31, and CQ-1 to CQ-7.
- `docs/roles/README.md` (RL-1 to RL-4), `docs/roles/builder.md` (BU-1 to BU-8), `docs/roles/test-author.md` (TA-1 to TA-14), `docs/roles/writer.md` (WR-1 to WR-12), `docs/roles/reviewer.md` (RV-1 to RV-12), `docs/roles/consultant.md` (CN-1 to CN-8), `docs/roles/researcher.md` (RS-1 to RS-5), `docs/roles/auditor.md` (AU-1 to AU-16), and `docs/roles/coordinator.md` (new: CO-1 to CO-14 and P-21 to P-24).
- Subdirectory rule files: `tests/support/host/AGENTS.md` (new), `skills/AGENTS.md`, `tests/AGENTS.md`, `tests/stories/AGENTS.md`, `apps/nanocore/AGENTS.md`, `apps/web/AGENTS.md`, `.github/workflows/AGENTS.md`, `docs/core/AGENTS.md`, the local rule file of the audit directory, `docs/cookbooks/AGENTS.md`, `docs/specs/AGENTS.md`, the local rule file of the change-record directory, and the `AGENTS.md` files of `packages/app-api-schemas`, `packages/codex-app-server-schema`, `packages/core-client`, `packages/models-dev-catalog`, `packages/policy-kernel`, `packages/protocol`, `packages/worker-protocol`, and `packages/worker-shim`. The file packages/config-schema/AGENTS.md is deleted.
- Deleted governance files: docs/change-execution.md, docs/change-execution-rationale.md, docs/writing.md, docs/agent-harnesses.md, docs/documentation-model.md, and docs/verification-instruments.md.
- Platform guides: `docs/toolchain.md`, `docs/deployment.md`, `docs/app-api.md`, and `docs/glossary.md`.
- Checks: `scripts/validate-doc-model.mjs`, `scripts/lib/doc-fields.mjs`, and `scripts/generate-doc-index.mjs` (the `governance` type is removed); `tests/doc-model.test.mjs` and `tests/doc-fields.test.mjs` (the prose mirror tests are replaced by a type-set check); `tests/agents-rules-structure.test.mjs` (new). The retired tests are tests/agents-root-contract.test.mjs, tests/change-execution-contract.test.mjs, and tests/verification-instruments-contract.test.mjs.
- `docs/core/truth-index.json` and `docs/core/truth-index.md`: citations of the deleted documentation model repointed to the surviving sources.
- Review round 2: `AGENTS.md` rows R-3, H-1, H-6, H-9, S-6, W-7, T-5, DM-8, DM-10, P-7a, P-7d, P-11, P-17, P-26, P-29, the Contract layer row, and the Transitional family row; `docs/roles/auditor.md` AU-3, AU-4, AU-13; `docs/roles/coordinator.md` CO-8, CO-12, CO-13, P-22, P-24; `docs/roles/writer.md` inputs and WR-3; `tests/support/host/AGENTS.md` HM-10; `.github/workflows/AGENTS.md`; `docs/specs/AGENTS.md`; the local rule file of the audit directory.
