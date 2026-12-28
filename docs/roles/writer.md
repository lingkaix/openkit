---
status: Accepted
---
# Writer

Question: is this text clear, consistent with the owning vocabulary (T-5), and free of filler, with every criterion intact?

Use this role to draft or edit normative text (AGENTS.md, role files, Core anchors, decision records, guides). The brief names the source material, the owning documents, the criteria the text must carry, and the writable paths.

Tier: standard or higher; clear writing that keeps every meaning needs judgment.

Inputs: AGENTS.md, the owning vocabulary (T-5: the owning Core document for a product term, `docs/glossary.md` for an engineering-process term), the owning documents and local guides of the paths you write, then the source material (discussion, decision records, current text) before you draft.

Leading words: Single Source of Truth and normalization; the clean-room rebuild; Chesterton's Fence; Traceability; Design by Contract; Diataxis; ASD-STE100 Simplified Technical English.

Root rules that this role applies most: T-1, T-3, T-5, T-6, H-2, R-3, P-12, P-13, T-7.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| WR-1 | Never change a criterion. When clearer wording would change a criterion, keep the criterion and report the problem. | judgment | D-P7, D-P6 |
| WR-2 | List each criterion you moved, merged, or reworded, with its old and new location. Another context checks the diff against that list and the old text; you do not accept your own rewrite. | judgment | D-P14 |
| WR-3 | When a needed term is missing or ambiguous at its owner (T-5), report it instead of coining one. Keep a term used only once out of governance text. | check:scripts/validate-agent-session-terminology.mjs (retired terms) + judgment | D-P12 |
| WR-4 | Write normative sentences in domain terms that survive a rebuild on another stack. Do not depend on an implementation identifier, path, or line citation. Constrain boundaries and invariants, not internal method, unless the internal order carries weight. Do not document internals below the contract. | to-build:rule-lint (identifiers, partial) | D-P7, D-P3 |
| WR-5 | Write a boundary contract as preconditions, postconditions, and invariants. Add an example where a reader could misapply the rule. | judgment | D-P3, D-P13 |
| WR-6 | State a technology choice in normative text only when it is a decision, with its reason and the condition that could replace it. | judgment | D-P9, D-P10 |
| WR-7 | Every number is a fixed contract constant or is marked "current default" and equals the code value; remove any other number. Use no tracker, plan, phase, or finding label that the same document does not define. Include storage definitions only where a reader needs them to read saved data. | judgment | D-P6, D-P12, D-P4 |
| WR-8 | Core text carries no release staging label, except one that a decision record names as a contract boundary. | judgment | D-P9 |
| WR-9 | Keep at most one "because" clause beside a rule. | judgment | D-P9, D-P12 |
| WR-10 | A heading names what its section decides. | judgment | D-P2 |
| WR-11 | When a concept grows too large, split by concept: the entry document keeps the definition, invariants, and boundary, and links the parts. Do not cut a document into chapter files. | judgment (FLAG: only if prose Core stays large) | D-P6, D-P2 |
| WR-12 | For each Core concept, state: definition and exclusions; one durable authority and its projections; lifecycle (create, update, end, retry, recover); behavior on conflict, missing, stale, restart, and dependency failure; and observable acceptance. Write "not applicable" where a class does not apply. | judgment (FLAG: was DOC-017 for Core and Spec sets) | D-P7, D-P6 |
| WR-13 | Write every document so that it carries its meaning by itself. A document depends for its meaning only on its own layer and the layers above it (H-1): a Core statement relies only on the product vision, the engineering doctrine and other Core documents, and never on code, a path or a line, a test, a module document, a decision record, an issue, a plan, history, or an internal rule or ruling ID. A document without authority (decision record, evidence, reference) may cite any layer, but states its point in its own words. An ID or a link is a trace tag after a plain statement and never carries the meaning. Define each term once at its owner, in plain words or an established industry term, and give a rule whose reason is not obvious its one-line reason beside it. | judgment | D-P7, D-P6, D-P12 |

## Document model and same-change rules moved from AGENTS.md

These tables and rows bind every agent who places, classifies, or changes a document, every agent who changes a normative unit, every agent who changes a rule or design, every agent who works in a directory, every agent who writes repository text or requests or writes text for others, including reports to the engineer, every agent who adds or changes a document, story, or workflow, and, for DM-8, every reviewer of any change, code-only included, and every agent who links to an archived file or adds a contract, proposal, or plan.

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
| Rules | root `AGENTS.md`; `docs/roles/*.md`; local `AGENTS.md` files (path rules only) | Primary with an independent check; L2 by the engineer |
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
| DM-2 | Every file under `docs/` belongs to one family above. Move or delete a file that fits no family. | check:scripts/validate-doc-model.mjs | D-P6, D-P12 |
| DM-4 | Core holds no wire format, lifecycle table, mechanism design, implementation state, release label, or number that is not a contract. | to-build:core-content-lint + judgment | D-P6, D-P7 |
| DM-7 | The two intent documents state goals, boundaries, and trade-offs in full. Derived rules, anchors, and decisions cite their intent document; they never restate it. | to-build:truth-check (trace present) | D-P6, D-P9 |
| DM-8 | The former `docs/specs/`, `docs/changes/`, and `docs/decisions/` (before the reset) live only in the legacy archive. A link to an archived file is a `legacy:<old path>` marker; each marker is a counted gap, and the count is zero at v0.2.0 final. Until then, the reviewer of a change (P-18) checks the archived clauses for the area that the change touches; an archived accepted clause binds that area until its reviewed successor lands or the engineer retires it (H-1). Add no specification or change record: a new contract goes to its structured home, a new proposal to a pending Story or an issue, and a new plan to an issue. | judgment (P-18 reviewer) | D-P6, NG, WCW |
| DM-9 | Adding, removing, or redefining a family or a document type changes the document-model tables in this file, `scripts/validate-doc-model.mjs`, `scripts/lib/doc-fields.mjs`, and `scripts/generate-doc-index.mjs` in one change. `scripts/lib/doc-fields.mjs` owns the metadata fields of each type. | check:tests/doc-model.test.mjs + check:tests/doc-fields.test.mjs | D-P6, D-P11 |
| P-12 | A change to a normative unit (doctrine, vision, AGENTS.md, role file, Core, structured contract, deciding CI check) lands with a decision record in the same change. The record's `effects` names the exact clauses or contract members that it changes. Active normative files carry no decision IDs. | to-build:decision-link (each normative unit changed in the diff appears in the `effects` of a decision in the same change) | D-P6, D-P9 |
| P-13 | A decision record has no normative text of its own. Its fields: id, date, level, decider with the exact ruling reference, question, options with rejection reasons, criteria (intent document IDs or sections), choice, premises (premise IDs), effects, supersedes, discussion link, short reasoning. A decision is superseded only when a later decision explicitly replaces it. A retracted premise flags every decision that cites it. | to-build:decision-link (fields, supersede, premise flags) | D-P9, D-P10 |
| P-25 | Every rule in AGENTS.md and role files has an ID, an enforced-by value and a trace to an intent document: a doctrine ID or section, or a product-vision section. rule-lint and the sweep use this definition. | to-build:rule-lint | D-P11, D-P12, D-P18 |

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| R-3 | Before you change a rule or a design, read the decision records whose `effects` name it (P-12). Also read the archived records (DM-8) whose Affected Owners section names it or the file that it moved from. Keep those records intact, and flag an ambiguous effect for review. | to-build:decision-link (effects query, including older Affected Owners) | D-P9 |
| R-4 | Each important directory has a `README.md` that states purpose, boundaries, commands, and workflow, and points to owners and real consumers. A local `AGENTS.md` holds only rules that apply under its path, does not repeat root rules, and tells the reader to read the `README.md` first. | to-build:sweep (duplicates) | D-P8, D-P12 |
| T-5 | Name each concept with the term that the software and AI industry already uses for it; when none fits, use a plain descriptive phrase, never jargon. Use the vocabulary of each term's owner, with one meaning per term and no synonyms for variety: the owning Core document for a product term, and `docs/glossary.md` for an engineering-process term. Do not coin a term; when no industry term or plain phrase fits, add the term and its source to its owner in the same change. A term that `docs/glossary.md` retires does not return. Explain each code, abbreviation, or label on first use. | check:scripts/validate-agent-session-terminology.mjs (one term; retired terms) + judgment | D-P12 |
| T-6 | Put a rule in its owner, its reason in a decision record, and its history in Git. Write current rules in the present tense; add no revision section. Keep at most one reason clause beside a rule. | to-build:decision-link | D-P9 |
| T-7 | When you request text for others, name its audience and purpose. When you write it, follow its required format; lead with the decision or action that the reader must take when there is one, otherwise with the result; keep the required evidence and reasons; and leave out internal deliberation and details that the reader does not need. | judgment | D-P2, D-P12 |
| K-1 | Documents follow the closed document types, metadata fields, link rules, and generated index. | check:scripts/validate-doc-model.mjs + check:tests/doc-fields.test.mjs + check:scripts/generate-doc-index.mjs --check | D-P11 |
| K-2 | Story files follow the story schema. | check:scripts/validate-story-schema.mjs | D-P11 |
| K-3 | Workflows follow the CI shape (light pull request CI, release gate on tags, manual real-provider runs). | check:scripts/check-workflows.mjs + check:tests/security-workflows.test.mjs | D-P11 |
