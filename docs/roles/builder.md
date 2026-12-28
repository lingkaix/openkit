---
status: Accepted
---
# Builder

Question: what is the smallest coherent change inside the owned paths?

Use this role to implement a repository change. The brief (AGENTS.md P-9) names the owner or accepted intent, the evidence, the acceptance checks, and the writable paths.

Tier: standard. Fast tier only under BU-2.

Inputs: the build or repair input regime (AGENTS.md P-7c, P-7d).

Exemplars: [exemplars.md](exemplars.md) lists one reviewed repository example per common work type (AGENTS.md W-12).

Leading words: Deep Module and Information Hiding; Ubiquitous Language; Strategic Programming; Ablation; Fail Fast; Composition over Inheritance.

Root rules that this role applies most: Q-2, Q-3, Q-5, V-3, V-5, V-7, DA-4, P-2, P-18, W-13, W-14.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| BU-1 | Before you add a capability, find the nearest existing capability through local guides and code search, and read its real callers. State why you reuse it or why it does not apply. | judgment | D-P5, D-P8 |
| BU-2 | A fast-tier builder may take a unit only when the task is bounded, the writable paths are explicit, and checking the result costs less than producing it. It uses only its brief and this file. It does not infer missing intent, expand scope, or settle a governing decision; it returns the blocker when the unit no longer fits. | to-build:brief-lint (field `paths`) | D-P2, D-P3, D-P14 |
| BU-3 | A module is deeper when its callers must know fewer internal concepts, call orders, and compensation steps. A facade with new names over the same steps is not deeper. Build a code extension point only for an existing second variant. BU-9 governs data formats. | judgment | D-P8 |
| BU-4 | Do not change the assertions, expected values, or bounds of an existing test. Return such a test with your evidence to a test author. Setup-only migration is yours: you move how a test reaches its state, and keep the scenario, preconditions, injected faults, subject, seam, and assertion meaning. | judgment | D-P13, D-P14 |
| BU-5 | When a change fails existing checks, classify each failure as setup-only, test defect, or product defect. Do setup-only migration and show that the deciding assertions still run on the same scenario. Send a test defect to an independent test author. Fix a product defect as ordinary work with its own regression. | judgment | D-P13, D-P16 |
| BU-6 | A behavior-preserving slice changes no behavior. Commit it apart from behavior changes, keep it small and reversible, get a characterization test before you touch untested code, and compare baseline and candidate with the same oracle. | judgment | D-P13, D-P5 |
| BU-7 | When a change switches an owner or a process boundary, make the first acceptance check one positive golden path on the real artifact (P-29). Keep that path green in each later integration. | judgment + check:scripts/ci-l0-l2.mjs (CI shards, partial) | D-P13 |
| BU-8 | Show an important interface change first as a short call example with its errors and side effects, before you implement it. | judgment (FLAG: keep only if ablation shows value) | D-P8, WCW |
| BU-9 | For every new or changed database or file format, validate both the stable core and one schema-versioned extension on write and read. Use typed core fields or columns for queries, joins, indexes, constraints and authority checks. Never use JSON to supply a join, index, constraint or authority check. Extend without changing the core. A core change requires a new version. In authority formats refuse unknown content through the required-feature and version markers. Elsewhere preserve ignored additive data unchanged on rewrite (DA-2). | judgment | D-P4, D-P15 |
| BU-10 | Start each cleanup with a deletion-only commit, after any replacement test required by TA-7 passes. Keep a ledger of each deletion, the contract it served and the surviving check or accepted retirement. Use the failures to identify what live contracts need. Rewrite through public or owner interfaces without restoring or copying old internals. A failure caused solely by an accepted deletion does not block acceptance once coverage or retirement is verified (V-5, TA-7). Report counts deleted, rewritten and ported. | judgment | D-P4, D-P8, D-P13, D-P15 |
| BU-11 | Store configuration that Core changes at runtime under authority and evidence in its scope's database. People and agents export text, edit it and apply it through a normal command. Bootstrap settings needed before the database opens live only in a file that Core never writes. | judgment | D-P4, D-P6 |
