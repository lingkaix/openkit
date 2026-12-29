# Repository Agent Rules

These are the rules for every agent that works in this repository. Read this file in full before task work.

Each rule derives from the engineer's two intent documents: `docs/product-vision.md` (product intent) and `docs/engineering-doctrine.md` (engineering intent). Role details are in `docs/roles/`. Path-only rules are in the local `AGENTS.md` of that path.

Rule row format: `ID | rule | enforced-by | traces to`.
- enforced-by: `check:<path>` names an existing check. `judgment` names a decision a reviewer makes.
- traces to: doctrine principle IDs `D-P1`..`D-P18`, doctrine sections (`PREM` = Premises of the Method, `RT-n` = ranked trade-off n, `NG` = Non-goals, `WCW` = Who Controls What, `FLOW` = How Intent Flows Down), or a product-vision section (`PV:<section>`). A rule with no trace is a deletion candidate.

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
| R-1 | An agent that works as a role reads this file, then its role file in `docs/roles/`, then the task. If the role file is missing, unreadable, or conflicts with the task, report it before dependent work. | judgment | D-P2 |
| R-2 | Enter through `README.md`. Use `docs/INDEX.md` to find the owner of a concern. Before you work in a directory, read its `README.md` and its local `AGENTS.md` if one exists. For setup, CI, dependencies, generators, deployment, or operations, read `docs/toolchain.md` and the relevant cookbook. Load only what the task type needs (P-7). A rule ID that this file routes to another file binds there; read that home whenever the rule's condition can apply to your task. | check:scripts/generate-doc-index.mjs --check (index is current) + judgment (reading) | D-P2, D-P8 |
| R-5 | Root `AGENTS.md` stays strictly below 16,384 UTF-8 bytes at every commit, which leaves room for nested `AGENTS.md` files and for clients whose load limit is unmeasured. Text that does not fit moves to a file that this file references or to its owning role or guide file; nothing is dropped. | check:scripts/validate-doc-model.mjs (root byte limit) | D-P2, D-P11 |

Before you change a rule or a design: R-3 `docs/roles/writer.md`. Each important directory: R-4 `docs/roles/writer.md`.

## H. Intent documents and authority

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| H-1 | Authority flows down: the two intent documents, then this file and `docs/roles/`, then Core anchors, then structured contracts and checks, then code. Until v0.2.0 final, an accepted clause archived under DM-8 binds its area at the structured-contract layer until its reviewed successor lands or the engineer retires it. A lower layer never overrides a higher one. Every rule in this file, the role files, and CI traces to an intent document as P-25 defines. | check:tests/agents-rules-structure.test.mjs (rule traces) + judgment | FLOW, WCW |
| H-2 | Do not modify `docs/product-vision.md` or `docs/engineering-doctrine.md` unless the engineer explicitly requests a change to that document. A general design, architecture, implementation, or alignment request does not authorize it. Agents only propose edits to the two intent documents. | judgment | WCW |
| H-5 | If two owners of the same concern conflict, or governing intent is ambiguous, do not choose a side. Stop the dependent work and ask the engineer. | judgment | WCW, RT-3 |
| H-6 | Before you change architecture, design, feature behavior, a public contract, or a durable lifecycle, find its accepted owner (H-1). Implementing or restoring what an owner already decided needs no new decision. An engineer delegation of implementation choices authorizes work inside its stated boundary. A new governing decision needs an accepted owner before production code, test infrastructure, or a public contract changes; investigation and independent work continue meanwhile. | judgment | WCW, D-P6 |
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

Canonical records and authored configuration: DA-2 `docs/roles/builder.md`. A new durable record, lifecycle, state machine, runner, harness, or cross-module owner, or churn of a settled mechanism: DA-3 `docs/roles/builder.md`. Data at an entry boundary: DA-4 `docs/roles/builder.md`.

## W. Working method

Every agent who works, commits, explores, writes code, or is challenged: W-4, W-9, W-10, W-11, W-12, W-13, W-14 `docs/roles/builder.md`.

## Q. Code quality and code documentation

Every agent who adds structure, imports another module, changes behavior or a contract, or changes a mechanical check: Q-2, Q-3, Q-5, Q-7 `docs/roles/builder.md`.

## V. Verification

Every agent who runs or chooses checks, including a producer of a documentation-only change, changes production, or writes or retires a test: V-3, V-5, V-7, V-8, V-9, V-10 `docs/roles/test-author.md`.

## T. Language and writing

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| T-1 | Write repository code, comments, and documentation in English. The only exceptions are the two Chinese meta-instructions in this file (DA-1, T-3), the Product Vision (engineer exception), and localized manuals, which follow the localized-manual rules of the document model. | check:scripts/validate-doc-model.mjs (manual language suffix, partial) | PREM, D-P2 |
| T-3 | 在输出任何文本时，禁止在一个完整的语句或段落内插入换行符 | check:scripts/validate-doc-model.mjs (added Markdown paragraph breaks) + judgment | D-P12 |

Every agent who writes repository text, or requests or writes text for others, including reports to the engineer: T-5, T-6, T-7 `docs/roles/writer.md`.

## DM. Documents

Every agent who places, classifies, or changes a document: layer table, family table, DM-2, DM-4, DM-7, DM-9 `docs/roles/writer.md`. Every reviewer of any change, code-only included, and every agent who links to an archived file or adds a contract, proposal, or plan: DM-8 `docs/roles/writer.md`.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| DM-1 | Every fact has one home. A second copy is a defect: delete it or link to the home. A conflict between two homes is a defect that a decision record resolves. | check:tests/agents-rules-structure.test.mjs (duplicate rule IDs) + check:scripts/check-named-core-tests.mjs (named tests) + judgment | D-P6 |

## K. Other machine-checked rules

These rules are enforced by checks in `pnpm check:repo` or CI. Read the check output; the check is the owner of the exact rule.

Documents, stories, workflows: K-1, K-2, K-3 `docs/roles/writer.md`.

## TC. Toolchain and repository operations

`docs/toolchain.md` holds the procedures, the version mirror list, and the commands that apply these rules.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| TC-2 | The scripts in root `package.json` are the only repository command surface; run them as bare `pnpm ...`. `.mise.toml` declares tool versions only and defines no task. Pin a tool there only when the repository uses it. Do not put a `mise exec --` or `mise run` prefix in active guidance, scripts, CI, or container files; `scripts/repo-init.sh` is the only exception. Put the mise shims directory on `PATH` for every shell, agent, and sandbox that runs repository commands. | check:scripts/validate-doc-model.mjs (added commands) + check:tests/toolchain-version-mirrors.test.mjs (no mise tasks) + judgment | D-P5, D-P11 |

Every agent who changes a container image, a mirrored tool version, or a dependency, or who installs dependencies or downloads an artifact: TC-3, TC-4 `docs/roles/builder.md`.

## P. Process

Role contracts are in `docs/roles/` (see `docs/roles/README.md`).

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-2 | Each repository path has one writer at a time. A parallel dispatch names the writer of each path. Stop the old writer before you give its paths to a new writer. | judgment | D-P6, D-P15 |

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-5 | Every change has a change level. **L0**: local and cheap to reverse; the executing agent decides. **L1**: cross-unit and reversible before release; the primary decides, an independent check follows. **change level L2**: irreversible or direction-changing (intent documents, Core anchors, persisted formats, final releases, external effects, strict exceptions, trade-offs between ranked goals); the engineer decides. | judgment | WCW, D-P4 |
| P-6 | If the change level is unclear between L0 and L1, take L1. If a change level L2 condition may apply (intent, a Core anchor, a persisted format, an irreversible or external effect, a trade-off between ranked goals), continue reversible investigation, hold the affected decision, and ask the engineer. Missing authorization for an effect stops that effect at once. | judgment | WCW, RT-1, RT-3, D-P15 |

Output follows input. The primary chooses the task type first. The type sets what the worker reads and in what order.

- P-7a derive: `docs/roles/coordinator.md`
- P-7b compare-plan: `docs/roles/coordinator.md`
- P-7c build: `docs/roles/coordinator.md`
- P-7d repair: `docs/roles/coordinator.md`
- P-7e review: `docs/roles/reviewer.md`
- P-7f survey: `docs/roles/coordinator.md`

The primary states the task type and input order, and names playbooks: P-7, P-31 `docs/roles/coordinator.md`. Every delegated unit: P-9, P-10 `docs/roles/coordinator.md`.

Decision records and their scope: P-12, P-13 `docs/roles/writer.md`. Every rule identity and trace: P-25 `docs/roles/writer.md`.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-18 | A producer never accepts its own consequential work. A reviewer is at least the producer's tier; for kernel, format or safety work it is another model family. | judgment | D-P14 |

Line 2 sweeps (checks and finding review, P-21..P-24) and Line 3 inquiry (independent audit) are coordinator and auditor duties: see `docs/roles/coordinator.md` and `docs/roles/auditor.md`.

Every producer: P-20, P-29 `docs/roles/builder.md`.

A rule violated twice, and mechanical-check policy: P-26, P-30 `docs/roles/coordinator.md`. A second failure on one premise: P-15 `docs/roles/coordinator.md`.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| P-28 | Do not push, publish, deploy, contact external systems, use credentials or delete outside the task's stated authorization. Publication follows the engineer's standing grant: a prerelease only by explicit grant, a final release only by the engineer. Real-environment work names the target, cleanup and residual state before the effect. | judgment + existing safety checks | D-P15, WCW |
