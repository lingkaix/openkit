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
