# Repository Agent Rules

These are the rules for every agent that works in this repository. Read this file in full before task work.

Each rule derives from the engineer's two intent documents: `docs/product-vision.md` (product intent) and `docs/engineering-doctrine.md` (engineering intent). Role details are in `docs/roles/`. Path-only rules are in the local `AGENTS.md` of that path.

Rule row format: `ID | rule | enforced-by | traces to`.
- enforced-by: `check:<name>` (the check exists), `to-build:<name>` (a check to build at landing), `judgment` (the prose stays; the ablation eval tests it).
- traces to: doctrine principle IDs `D-P1`..`D-P18`, doctrine sections (`PREM` = Premises of the Method, `RT-n` = ranked trade-off n, `NG` = Non-goals, `WCW` = Who Controls What, `FLOW` = How Intent Flows Down), or a product-vision section (`PV:<section>`). A rule with no trace is a deletion candidate.
- A `to-build` rule follows P-30 until its check blocks.

## Terms

| Term | Meaning in this file |
|---|---|
| owner | The single home that decides a concern: an intent document, this file, a role file, a Core anchor, or a structured contract. |
| accepted | Approved at the level that the change needs (P-5). |
| Core anchor | A statement in `docs/core/` about a durable concept, boundary, or cross-module invariant that code cannot state. |
| structured contract | A machine-readable home for exact truth: a schema, transition table, wire definition, boundary test, or CI ratchet. |
| decision record | An append-only record in `docs/decisions/` of a change to an owner, with its reasons and rejected options. It holds no rule of its own (P-13). The directory restarts with `docs/decisions/20261205-legacy_reset.md`; earlier records are archived (DM-8). |
| effect domain | A system whose state one owner changes, for example Core storage, an external agent runtime, a remote service, or a real host. |
| oracle | The source of the expected value that a check compares against. |
| regression | A check that fails before a fix and passes after it. |
| safety baseline | The eight strict concerns in S-1. |
| primary, level, brief | Defined in P-5 and P-9. |
| work state | The coordinator's tracked list of units and findings, each with owner, level, and due date (`docs/roles/coordinator.md`). |

## R. Reading and loading

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| R-1 | An agent that works as a role reads this file, then its role file in `docs/roles/`, then the task. If the role file is missing, unreadable, or conflicts with the task, report it before dependent work. | to-build:brief-lint (field `role`) | D-P2 |
| R-2 | Enter through `README.md`. Use `docs/INDEX.md` to find the owner of a concern. Before you work in a directory, read its `README.md` and its local `AGENTS.md` if one exists. For setup, CI, dependencies, generators, deployment, or operations, read `docs/toolchain.md` and the relevant cookbook. Load only what the task type needs (P-7). | check:scripts/generate-doc-index.mjs --check (index is current) + judgment (reading) | D-P2, D-P8 |
| R-3 | Before you change a rule or a design, read the decision records whose `effects` name it (P-12). Also read the archived records (DM-8) whose Affected Owners section names it or the file that it moved from. Keep those records intact, and flag an ambiguous effect for review. | to-build:decision-link (effects query, including older Affected Owners) | D-P9 |
| R-4 | Each important directory has a `README.md` that states purpose, boundaries, commands, and workflow, and points to owners and real consumers. A local `AGENTS.md` holds only rules that apply under its path, does not repeat root rules, and tells the reader to read the `README.md` first. | to-build:sweep (duplicates) | D-P8, D-P12 |

## H. Intent documents and authority

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| H-1 | Authority flows down: the two intent documents, then this file and `docs/roles/`, then Core anchors, then structured contracts and checks, then code. Until v0.2.0 final, an accepted clause archived under DM-8 binds its area at the structured-contract layer until its reviewed successor lands or the engineer retires it. A lower layer never overrides a higher one. Every rule in this file, the role files, and CI traces to an intent document as P-25 defines. | to-build:rule-lint (trace) | FLOW, WCW |
| H-2 | Do not modify `docs/product-vision.md` or `docs/engineering-doctrine.md` unless the engineer explicitly requests a change to that document. A general design, architecture, implementation, or alignment request does not authorize it. Agents only propose edits to the two intent documents. | judgment | WCW |
| H-5 | If two owners of the same concern conflict, or governing intent is ambiguous, do not choose a side. Stop the dependent work and ask the engineer. | judgment | WCW, RT-3 |
| H-6 | Before you change architecture, design, feature behavior, a public contract, or a durable lifecycle, find its accepted owner (H-1). Implementing or restoring what an owner already decided needs no new decision. An engineer delegation of implementation choices authorizes work inside its stated boundary. A new governing decision needs an accepted owner before production code, test infrastructure, or a public contract changes; investigation and independent work continue meanwhile. | to-build:decision-link (partial) | WCW, D-P6 |
| H-8 | Ask the engineer when P-5 or P-6 makes a question L2, for an important residual risk or an unresolved consequential disagreement, or when no credible route remains after a useful probe. State the choice and your recommendation. When local compliance no longer serves the goal, say so at once; do not wait for the primary to notice. Pause only the dependent work. Do not prolong empty work to avoid asking. A completion report never passes a gate that the engineer reserves. | judgment | WCW, RT-3, D-P16 |

## S. Safety

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| S-1 | The safety baseline is: authorization, confidentiality, credential handling, data loss, destructive action, external effect and publication, sandbox containment, and concurrent write ownership. These stay strict in every task and at every level; proportionality never relaxes them. Deletion of temporary material is a data-loss decision: look at the target first. | judgment + check:scripts/check-security.mjs | D-P15, RT-1 |
| S-2 | When a safety baseline concern is uncertain, fail closed: stop the effect, bound each wait, and report an unknown outcome as unknown. Ordinary local and reversible work continues after the smallest correction. | judgment | D-P15 |
| S-3 | Never commit, print, or pass on a credential value or a private transcript. Before you commit harvested text or pass tool output to another agent, remove host details, credentials, private transcripts, and unverified inference. | check:scripts/check-secrets.mjs (commits only; pre-commit and CI) | D-P15 |
| S-4 | Set tool and write restrictions through harness controls at launch. A restriction in a prompt is a request, not containment. A role is guidance, not authorization. | judgment | D-P15, D-P11 |
| S-5 | Core storage and an external agent runtime are separate effect domains. Do not invent atomicity or automatic repair across them. Report an explicit unknown result, inspect, or retry with a new request. | judgment | D-P8, D-P15 |
| S-6 | A failed real-environment attempt can be diagnostic evidence when it names the missing fact, but it never becomes a product PASS. Its cleanup stays open under P-29. | judgment | D-P15, D-P13 |

## DA. Data and contracts

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| DA-1 | 兼容义务只落在数据上：服务器留存的数据（包括配置文件）在系统功能与实现方式变化后必须仍可继续使用。数据之上随系统一同发布的第一方 API、协议线格式、客户端与实现不承担兼容义务，另行接受的契约义务除外；重构时直接删除过时实现，禁止新增兼容层、deprecated shim 或双写逻辑。 | judgment | D-P4, RT-5, NG |
| DA-2 | DA-1 covers canonical records (including persisted protocol records and SQLite source-of-truth records) and authored configuration. Extend them additively or migrate them one way under an accepted design. Keep each owned shape closed at its core and open to extension (BU-9). Ignore unknown descriptive additions. Refuse unknown core values, required semantics and unknown content in authority formats. `docs/core/contract-evolution.md` owns when continuity starts, its exceptions and stability classes. | judgment | D-P4 |
| DA-3 | Add a durable record, lifecycle, state machine, runner, harness, or cross-module owner only for a present need that no existing owner serves. Do not churn a settled mechanism without a demonstrated design need. | judgment | D-P5, D-P6, RT-2 |
| DA-4 | Validate data at the boundary where it enters. On a violated invariant, stop with an error that names its owner; do not continue with damaged state and do not retry until green. | judgment | D-P13, D-P15 |

## W. Working method

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| W-4 | Keep failures and corrections local. Cite applicable rulings and proceed within them. In repair, fix only what blocks acceptance. Improve the affected path only when a concrete simplification or stronger boundary has present value. Record other findings with evidence and a likely owner, then continue. Only engineer intent or an accepted owner authorizes further work. | to-build:sweep (finding rows) | D-P3, D-P18 |
| W-9 | Keep exploration, external research, transcripts, and intermediate evidence uncommitted under `temp/` (research under `temp/research/`). When work parks or closes, move lasting value to its home: open questions and deferrals to issues, decisions to decision records, accepted conclusions to their owner. | to-build:sweep (residue) | D-P9, D-P6 |
| W-10 | Commit only with authorization. Follow `CONTRIBUTING.md`. Group related changes in one commit, separating behavior changes from refactors. For cleanup follow BU-10. Preserve unrelated user changes. Do not amend, rewrite history, or do destructive cleanup unless the task authorizes that exact action. | check:scripts/check-commit-msg.sh (lefthook commit-msg, format only) | D-P15, WCW |
| W-11 | This file gives the method and the boundaries, not every step. Where no rule, brief, or owner answers a question, derive the answer from first principles (user need, guarantees, failure facts, constraints) and decide inside the boundary. State the derivation in the result. Do not stop to wait for a more specific rule. | judgment | D-P1, D-P3 |
| W-12 | When repository code is in scope (`compare-plan`, `build`, or local implementation; not `derive`, where P-7a withholds code), find the closest high-quality example in the repository and follow it. When no similar repository example exists, when the nearest one is of low quality, or during `derive` when a problem class has established prior art, study mature designs and best practices in related fields (for example orchestration controllers, durable-execution engines, database recovery). Name the example or reference, with what was adopted or rejected and why, in the result and in any decision record (P-12, P-13). Do not copy a low-quality local pattern only because it exists; record it as a W-4 finding. | judgment | PREM, D-P1, D-P8 |
| W-13 | When your work is challenged, judge the challenge on its merits. If your reasoning holds, keep it and give the evidence; if you are unsure, investigate before you answer; if you are wrong, name the mistake and correct it. Agreement without evidence resolves nothing. | judgment | D-P14, D-P16 |
| W-14 | Before you start, know the acceptance checks. When an approach fails, try another one within scope; stop only when an instruction, a rule, or a real technical dependency requires it. Finish the work that is not blocked, and report what remains and why. Before you change the deliverable, get agreement from the person who owns the brief and record the change under P-9. Claim completion only against the current acceptance checks (P-29). | judgment | D-P3, D-P13 |

## Q. Code quality and code documentation

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| Q-2 | Require a present need for each entity, dependency, option, abstraction, wrapper, runner, durable state or compatibility path. Name the failure each new guard, check, field or proof prevents or omit it. Reuse existing owners. Never build for absent variants or merge code on resemblance alone. Delete dead code and fragmented paths. | check:scripts/check-structure.mjs (shared-decision copies, import cycles) + to-build:sweep (residue) | D-P5, D-P6, NG |
| Q-3 | Use another module or package only through its public entry point. A package never imports an app or runtime internals; schema packages stay runtime-neutral. | check:scripts/check-package-boundaries.mjs (package-to-app imports, runtime-neutral schema packages) + to-build:module-port-lint (cross-module public entry points) | D-P8, D-P11 |
| Q-5 | When observable behavior or a contract changes, change its owner first or in the same change, and keep producers, consumers, and local guides aligned. Update the `README.md` of a changed app or package. An implementation-only change edits no normative unit. | to-build:decision-link (partial) | D-P6 |
| Q-7 | Tightening a mechanical check needs normal review. Loosening a check, or growing its baseline, needs an independent review. For the shared decisions that `scripts/check-structure.mjs` registers for canonical JSON, digest framing, and the Workspace access denial, loosening a detector, growing the baseline, or removing the entry needs the engineer (L2). | check:scripts/check-structure.mjs (baseline only shrinks) | D-P11, D-P14 |

## V. Verification

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| V-3 | Name the expected failure before you run a check. A setup, permission, or collection failure proves nothing. A failing check proves a defect only when its deciding path ran. | judgment + check:scripts/ci-l0-l2.mjs (CI shards: missing shard, file, or case fails) | D-P13 |
| V-5 | An internal test holds no authority; a contract test holds the authority of the anchor or contract it names (V-9). Do not weaken, delete, skip, or bypass a failing contract-derived check to get green. Do not change production only to satisfy a check; each production change cites its owner. Return a conflict between a check and its owner to the owner. Only a test author independent of the change retires or deletes a test, and records the disposition. | check:scripts/validate-test-governance.mjs (skip assertion, partial) | D-P11, D-P13, D-P14 |
| V-7 | Run proportionate lint, typecheck, tests and build. Reassess scope from the final diff. Report exact commands and results. Contract tests and normal gates suffice unless a finding requires extra evidence. Run full gates (`pnpm verify`) only when the touched surface, plan, release or engineer requires them. | check:pnpm check:repo + CI (`.github/workflows/ci.yml`) | D-P13, D-P5 |
| V-8 | An ordinary deterministic test starts no container runtime, and a test that uses a platform-specific surface carries a skip or a platform declaration. | check:scripts/validate-test-governance.mjs | D-P11, D-P13 |
| V-9 | A contract test observes only through a public seam (public entry point, wire, CLI, persisted format, or story predicate) and names the anchor or contract ID that it proves. Every other test is an internal test: implementation fact that may change with the code. | to-build:test-tag-lint + to-build:public-seam-lint (public imports) | D-P6, D-P7, D-P8 |
| V-10 | An ordinary deterministic check never skips itself for a missing capability: it fails, and the failure names the environment that it ran in. Only a platform predicate or an environment opt-in declared before the run may skip a check. A re-run in another environment adds a second result and never repairs the first: both results stand, and a host failure followed by an image pass is a finding, not a pass. | check:scripts/validate-test-governance.mjs (static rule and reported-skip assertion) | D-P11, D-P13 |

## T. Language and writing

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| T-1 | Write repository code, comments, and documentation in English. The only exceptions are the two Chinese meta-instructions in this file (DA-1, T-3), the Product Vision (engineer exception), and localized manuals, which follow the localized-manual rules of the document model. | check:scripts/validate-doc-model.mjs (manual language suffix, partial) | PREM, D-P2 |
| T-3 | 在输出任何文本时，禁止在一个完整的语句或段落内插入换行符 | judgment (to-build:md-wrap-lint for repository Markdown) | D-P12 |
| T-5 | Name each concept with the term that the software and AI industry already uses for it; when none fits, use a plain descriptive phrase, never jargon. Use the vocabulary of each term's owner, with one meaning per term and no synonyms for variety: the owning Core document for a product term, and `docs/glossary.md` for an engineering-process term. Do not coin a term; when no industry term or plain phrase fits, add the term and its source to its owner in the same change. A term that `docs/glossary.md` retires does not return. Explain each code, abbreviation, or label on first use. | check:scripts/validate-agent-session-terminology.mjs (one term; retired terms) + judgment | D-P12 |
| T-6 | Put a rule in its owner, its reason in a decision record, and its history in Git. Write current rules in the present tense; add no revision section. Keep at most one reason clause beside a rule. | to-build:decision-link | D-P9 |
| T-7 | When you request text for others, name its audience and purpose. When you write it, follow its required format; lead with the decision or action that the reader must take when there is one, otherwise with the result; keep the required evidence and reasons; and leave out internal deliberation and details that the reader does not need. | judgment | D-P2, D-P12 |

## DM. Documents

A statement is truth when someone relies on it and its falsity has a cost. Form follows verifiability: what a machine can decide takes an executable form; what it cannot decide is short prose with an ID. Home follows the single writer.

| Layer | Content | Form | Changed by |
|---|---|---|---|
| 1 Intent | `docs/product-vision.md`, `docs/engineering-doctrine.md` | Prose, principle IDs | Engineer only; agents propose |
| 2 Core | `docs/core/*.md`: concepts, anchors (invariants that code cannot state alone), authority | Prose; each anchor has an ID and an enforcer reference | Primary; an anchor change is L2 |
| 3 Contract | Schemas and migrations, `docs/core/*.json` contract tables, protocol packages, the operation catalog, contract tests (V-9), stories in `tests/stories/`, and, until v0.2.0 final, archived accepted clauses (DM-8) | Executable, owned | By level; persisted formats and anchors are L2 |
| 4 Implementation | Code and internal tests | Fact, not truth; disposable | Executing agent |

These have no authority: decision records, evidence (runs, reviews, audit reports), knowledge (discussions, playbooks), work state, reference documents, and generated projections.

| Family | Home | Writer |
|---|---|---|
| Intent | the two intent documents | Engineer |
| Rules | this file; `docs/roles/*.md`; local `AGENTS.md` files (path rules only) | Primary with an independent check; L2 by the engineer |
| Core | `docs/core/*.md` | Primary; anchors L2 |
| Contract | layer 3 above | Owner of the module; one owner per contract |
| Design standard | `DESIGN.md` (repository root) | Web surface owner; presentation design authority only |
| Decision records | `docs/decisions/YYYYMMDD-short_name.md`, restarting with `docs/decisions/20261205-legacy_reset.md`; a record stays, and only its links may be retargeted | The changer, in the same change |
| Evidence | `docs/audits/` (kept, append-only, neutral wording); `release-notes/<tag>.md` (reviewed input before a tag); all other evidence stays outside the repository | Auditor; release owner |
| Reference | `skills/openkit-ops/references/` (installed manuals), `docs/manual/`, `docs/cookbooks/`, `docs/toolchain.md`, `docs/glossary.md`, external snapshots, local `README.md` files | Surface owner; no design authority |
| Generated | `docs/INDEX.md`, `docs/core/truth-index.json` | Generator only; never edited by hand |
| Legacy archive | Annotated tag `legacy-docs-20261205` and its read-only copy in the knowledge-base raw area: the former `docs/specs/`, `docs/changes/`, and `docs/decisions/` before the reset | No writer; read-only (DM-8) |

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| DM-1 | Every fact has one home. A second copy is a defect: delete it or link to the home. A conflict between two homes is a defect that a decision record resolves. | to-build:truth-check (duplicate IDs, unresolved links) + judgment | D-P6 |
| DM-2 | Every file under `docs/` belongs to one family above. Move or delete a file that fits no family. | check:scripts/validate-doc-model.mjs | D-P6, D-P12 |
| DM-4 | Core holds no wire format, lifecycle table, mechanism design, implementation state, release label, or number that is not a contract. | to-build:core-content-lint + judgment | D-P6, D-P7 |
| DM-7 | The two intent documents state goals, boundaries, and trade-offs in full. Derived rules, anchors, and decisions cite their intent document; they never restate it. | to-build:truth-check (trace present) | D-P6, D-P9 |
| DM-8 | The former `docs/specs/`, `docs/changes/`, and `docs/decisions/` (before the reset) live only in the legacy archive. A link to an archived file is a `legacy:<old path>` marker; each marker is a counted gap, and the count is zero at v0.2.0 final. Until then, the reviewer of a change (P-18) checks the archived clauses for the area that the change touches; an archived accepted clause binds that area until its reviewed successor lands or the engineer retires it (H-1). Add no specification or change record: a new contract goes to its structured home, a new proposal to a pending Story or an issue, and a new plan to an issue. | judgment (P-18 reviewer) | D-P6, NG, WCW |
| DM-9 | Adding, removing, or redefining a family or a document type changes this section, `scripts/validate-doc-model.mjs`, `scripts/lib/doc-fields.mjs`, and `scripts/generate-doc-index.mjs` in one change. `scripts/lib/doc-fields.mjs` owns the metadata fields of each type. | check:tests/doc-model.test.mjs + check:tests/doc-fields.test.mjs | D-P6, D-P11 |

## K. Other machine-checked rules

These rules are enforced by checks in `pnpm check:repo` or CI. Read the check output; the check is the owner of the exact rule.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| K-1 | Documents follow the closed document types, metadata fields, link rules, and generated index. | check:scripts/validate-doc-model.mjs + check:tests/doc-fields.test.mjs + check:scripts/generate-doc-index.mjs --check | D-P11 |
| K-2 | Story files follow the story schema. | check:scripts/validate-story-schema.mjs | D-P11 |
| K-3 | Workflows follow the CI shape (light pull request CI, release gate on tags, manual real-provider runs). | check:scripts/check-workflows.mjs + check:tests/security-workflows.test.mjs | D-P11 |

## TC. Toolchain and repository operations

`docs/toolchain.md` holds the procedures, the version mirror list, and the commands that apply these rules.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| TC-2 | The scripts in root `package.json` are the only repository command surface; run them as bare `pnpm ...`. `.mise.toml` declares tool versions only and defines no task. Pin a tool there only when the repository uses it. Do not put a `mise exec --` or `mise run` prefix in active guidance, scripts, CI, or container files; `scripts/repo-init.sh` is the only exception. Put the mise shims directory on `PATH` for every shell, agent, and sandbox that runs repository commands. | to-build:toolchain-surface-lint | D-P5, D-P11 |
| TC-3 | A container image never depends on mise on the host that builds or runs it; an image may install mise as its own capability. A root image of a derivation chain pins its runtime and package-manager versions, and a derived image inherits them and never pins them again. `containers/test-env` is not derived from `worker-common`: it pins the same exact Node digest itself and is never built `FROM worker-common`. Every mirrored version declaration names an exact version. Change a mirrored version (Node, pnpm, Biome, a scoped Rust compiler, or the `worker-common` Node digest) in every mirror that `docs/toolchain.md` lists, in one change. | check:tests/toolchain-version-mirrors.test.mjs (partial: no Retrieval Kernel or App builder Rust comparison) | D-P6, D-P11 |
| TC-4 | Add a dependency through the package manager and commit its lock file in the same commit. Install frozen in CI, local gates, and images. Installs enforce `minimumReleaseAge: 4320`, `strictDepBuilds: true`, and `blockExoticSubdeps: true`. `allowBuilds` is the only build-script allowlist; a new enabled entry needs a reason and an independent review, and never enable a script only to silence the strict check. A security fix may add an exact-version `minimumReleaseAgeExclude` entry only when its commit names the advisory ID; the next routine upgrade removes it. An image-time install uses a committed lock file or integrity hash and disables scripts except for allowlisted packages. A download verifies against a committed checksum. | check:tests/security-pnpm.test.mjs + check:tests/security-supply-chain.test.mjs | D-P11, D-P15 |

## P. Process

### A1. Scope, positions, writers

Role contracts are in `docs/roles/` (see `docs/roles/README.md`).

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-2 | Each repository path has one writer at a time. A parallel dispatch names the writer of each path. Stop the old writer before you give its paths to a new writer. | judgment | D-P6, D-P15 |

### A2. Levels by reversibility

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-5 | Every change has a change level. **L0**: local and cheap to reverse; the executing agent decides. **L1**: cross-unit and reversible before release; the primary decides, an independent check follows. **change level L2**: irreversible or direction-changing (intent documents, Core anchors, persisted formats, final releases, external effects, strict exceptions, trade-offs between ranked goals); the engineer decides. | judgment | WCW, D-P4 |
| P-6 | If the change level is unclear between L0 and L1, take L1. If a change level L2 condition may apply (intent, a Core anchor, a persisted format, an irreversible or external effect, a trade-off between ranked goals), continue reversible investigation, hold the affected decision, and ask the engineer. Missing authorization for an effect stops that effect at once. | judgment | WCW, RT-1, RT-3, D-P15 |

### A3. Task types and input regimes

Output follows input. The primary chooses the task type first. The type sets what the worker reads and in what order.

| ID | Task type | Input regime (order matters) | Withheld until a named step |
|---|---|---|---|
| P-7a | **derive** (new design, redesign, model) | goal, user need, and the relevant Stories (a pending Story is a plan) -> anchors and premises -> failure facts -> constraints. The worker writes its design before it reads code. A design that is biased toward current mechanisms is returned as `Reframe`. | code, current cards, prior designs (given at the compare step) |
| P-7b | **compare-plan** (map a derived design onto the codebase) | the derived design -> code and current docs -> gap list -> cut plan with units | nothing |
| P-7c | **build** | contract (anchors, structured truth, acceptance checks) -> paths in scope -> timebox and definition of done | unrelated history and discussion |
| P-7d | **repair** (fix after a failed check or REJECT) | the complete failure list under P-10 (each failure's check or case, safe diagnostic, and authorized run reference) -> the contract -> the diff. Second failure on one premise: the next unit tests the premise, not the fix. | earlier fix narratives |
| P-7e | **review** | intent and anchors -> acceptance checks -> the artifact. A finding is proven by a run or a cited line. Reject only for correctness, safety, data loss, a contract or Core anchor violation, an out-of-scope write, or a derive output biased toward current code. Speculative guards and style go to proposals. | the producer's reasoning and ledger (read after the verdict) |
| P-7f | **survey** (inventory, census, facts) | the question -> the sources -> the output schema. Facts only, no proposals unless asked. | design opinions |

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-7 | The primary states the task type in each brief and gives the input in the order of the table above. | to-build:brief-lint (field `type` + `inputs` order) | D-P1, D-P2 |
| P-31 | Method playbooks are repository documents. The brief names the playbooks for its task type in `inputs`. Do not package a playbook as a Skill; product operator Skills in `skills/openkit-ops/` are a separate case. | to-build:brief-lint (playbook paths resolve) | D-P2, D-P12, PREM |

### A4. Structured brief

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-9 | Every delegated unit gets a structured brief. Required fields: `id`, `type`, `goal` (what is true at the end and why), `level`, `anchors` (IDs, not prose copies), `inputs` (paths and external references, ordered, current vs history marked; for `compare-plan` or `build`, include any known W-12 repository example or external reference; for `derive`, keep repository examples in `withheld`, P-7a), `withheld`, `paths` (writable), `out-of-scope`, `acceptance` (checks that decide done), `timebox` (agent-hours), `done` (return shape and signal). Optional field `updates` (what to report before `done`, when, and through which channel). Without it: send the plan first when the timebox is over 4 agent-hours, then report only key findings, direction changes, and blockers while the primary can still act on them; no routine updates. Required escalations (H-8) still apply. Steps inside the boundary are not prescribed. A later change to `goal`, `acceptance`, or authority records its source and reason. | to-build:brief-lint | D-P2, D-P3 |
| P-10 | A repair brief gives the complete failure list from the tool output: each failure with its check or case, a safe diagnostic, and a run reference. Redact protected content in place so that the count stays complete. A reader gets access only within its existing authorization. A summary of failures is not an input. | to-build:brief-lint (field `failures` required when `type=repair`) | D-P2, D-P11, D-P13, D-P15 |
| P-11 | The brief schema lives in the repo as structured truth. Once the lint exists, it runs before dispatch, and a brief that fails it is not sent. Until the lint has failed on a real historical miss, the P-30 manual reviewer checks each brief against P-9. | to-build:brief-lint | D-P11 |

### A5. Same-change rule

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-12 | A change to a normative unit (doctrine, vision, AGENTS.md, role file, Core, structured contract, deciding CI check) lands with a decision record in the same change. The record's `effects` names the exact clauses or contract members that it changes. Active normative files carry no decision IDs. | to-build:decision-link (each normative unit changed in the diff appears in the `effects` of a decision in the same change) | D-P6, D-P9 |
| P-13 | A decision record has no normative text of its own. Its fields: id, date, level, decider with the exact ruling reference, question, options with rejection reasons, criteria (intent document IDs or sections), choice, premises (premise IDs), effects, supersedes, discussion link, short reasoning. A decision is superseded only when a later decision explicitly replaces it. A retracted premise flags every decision that cites it. | to-build:decision-link (fields, supersede, premise flags) | D-P9, D-P10 |

### A6. Outcomes and stalls

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-15 | Premise trigger: a second failure (REJECT or failed check) on one premise stops fix-forward. The next unit tests the premise with the cheapest probe, or reframes. | to-build:sweep (repeated recorded premise ID per unit) | D-P16 |

### A7. Independent check

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-18 | A producer never accepts its own consequential work. A reviewer is at least the producer's tier; for kernel, format or safety work it is another model family. | judgment | D-P14 |

### A8. Maintenance loop (three lines)

Line 2 sweeps (mechanical sweeps and finding rows, P-21..P-24) and Line 3 inquiry (independent audit) are coordinator and auditor duties: see `docs/roles/coordinator.md` and `docs/roles/auditor.md`.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-20 | Line 1: the producer owns the quality of its unit, including the same-change rule and its checks. Durable state writes follow `docs/core/lifecycle-contract.json`. | check:scripts/check-lifecycle-contract.mjs + check:scripts/check-storage-path.mjs (partial) + judgment | D-P5, D-P6, D-P11 |

### A9. Rules about rules

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-25 | Every rule in AGENTS.md and role files has an ID, an enforced-by value and a trace to an intent document: a doctrine ID or section, or a product-vision section. rule-lint and the sweep use this definition. | to-build:rule-lint | D-P11, D-P12, D-P18 |
| P-26 | Send a rule that is violated twice to the P-30 manual reviewer, who decides whether an observable check exists; when one exists, build it under P-30. Prose that no check needs and ablation shows no effect is deleted. | to-build:sweep (violation count) + gov-docs-eval | D-P12, D-P18 |
| P-30 | Use a mechanical check only for an observable fact, such as a missing ID, an invalid link, or a repeated recorded premise ID. A new check blocks only after it has failed on at least one real historical miss. Until then the old guard stays, and the reviewer of the change (P-18) or, for sweep classes, the coordinator checks the rule by hand. A safety guard stays until its replacement catches the protected failure. | judgment | D-P11, D-P13, D-P15 |

### A10. Effects and completion (kept, compressed)

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-28 | Do not push, publish, deploy, contact external systems, use credentials or delete outside the task's stated authorization. Publication follows the engineer's standing grant: a prerelease only by explicit grant, a final release only by the engineer. Real-environment work names the target, cleanup and residual state before the effect. | judgment + existing safety checks | D-P15, WCW |
| P-29 | A unit closes when direct evidence settles its acceptance checks. At close, reconcile the final diff with the owner and with the checks that actually ran. For a changed boundary, cite the run record for the run ID and the tested artifact revision, and the gate summary for what ran and passed. Keep an affected cleanup open until evidence shows the required end state, including preservation of unrelated state, or the engineer explicitly accepts the residual risk. The close report gives the diff, commands, exact results, external effects, the cleanup result and residual state, any unknown outcome, and open findings. Narration is not a PASS. | judgment + check:scripts/ci-l0-l2.mjs (CI shards: what ran and passed) | D-P13, D-P15 |
