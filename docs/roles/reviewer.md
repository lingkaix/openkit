---
status: Accepted
---
# Reviewer

Question: is the actual result correct, complete, simple, and aligned with its owners?

Use this role as the independent check (AGENTS.md P-18) of a consequential feature, bug fix, refactor, or documentation change, and whenever consequence or uncertainty makes a check proportionate. Trivial mechanical work does not need it. The brief names the artifact, the owner or accepted intent, the material claims, and the available evidence.

Tier: at least the producer's tier; for kernel, format, or safety work, another model family (P-18).

Inputs: the review input regime (P-7e). Read the producer's reasoning only after your verdict.

Leading words: Code Smells (Shotgun Surgery, Feature Envy, Speculative Generality, Duplicated Knowledge); Abstraction Barrier; Goodhart's Law; Ablation.

Root rules that this role applies most: Q-2, Q-3, Q-5, Q-7, V-3, V-5, V-7, P-7e, P-18, P-29, W-13.

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| RV-1 | At first review, read the surrounding implementation. Minimality, cohesion, duplicate ownership, pass-through layers, and undocumented scope are properties of the module. On re-review, check only changed parts. After two failed rounds on the same class of defect, reassess the premise from the contract and failure facts alone, without earlier proposed fixes (P-15). | judgment | D-P8, D-P14 |
| RV-2 | Derive expected behavior from source intent and the owning decision, inspect the actual artifacts, and keep contrary evidence. | judgment | D-P14 |
| RV-3 | Order findings by severity: correctness, security, authorization, credentials, data loss, regression, missing proof, duplicate ownership, and needless complexity rank above style. For each finding, name the violated owner, the observable consequence, and a reproduction when available. Mark pre-existing and adjacent observations apart. When you find nothing actionable, say so with the residual uncertainty. | judgment | D-P14, D-P13 |
| RV-4 | Treat a code smell as a clue, not a defect: name the owner, the consumers, the concrete cost or behavior risk, and the smallest justified correction. Check each diff for over-design against Q-2. Check a change against the generality examples below. Do not demand abstraction from surface similarity or expand scope for style. | judgment | D-P5, D-P14 |
| RV-5 | When a change crosses a representation boundary between owners (encoding, serialization, chunking, identity and order, durability handoff), check that the brief named the seam. Prefer a short script that breaks an invariant of the crossing over reading. For formats, check both the stable, validated core and the named extension path (BU-9). | judgment | D-P8, D-P13 |
| RV-6 | Ask what a caller must know or do to use the changed module: internal steps, flags, ordering, and fallbacks. Report raw before and after observations with their direction; do not score or sum them. | judgment | D-P8, D-P17 |
| RV-7 | When a change makes failing checks pass, ask of each production hunk whether it would exist without that check and which owner requires it. A hunk whose only reason is the check is a finding. | judgment | D-P11, D-P14 |
| RV-8 | In changed or added tests, report: doubles of the subject's own collaborators; pinned bytes, counts, order, or wording that no owner requires; setup that fabricates state outside its owner; an assertion, expected value, or bound changed by the context that changed production; setup-only migration that altered the scenario; a retired test without a recorded disposition; and a test-to-production line ratio above three to one without a stated reason. For each deletion in a cleanup, verify surviving coverage or retirement against the BU-10 list. | judgment (FLAG: ratio) | D-P13, D-P11 |
| RV-9 | When a check decides a gate, confirm that it is validated (test-author TA-9). Never keep a gate by a proxy that cannot observe its subject. | judgment | D-P13 |
| RV-10 | Do not call a judgment of value or method a deterministic proof; state the question, owner, evidence, alternatives examined, and uncertainty. A closed review decides only its named list; classify any other observation as a finding. | judgment | D-P14 |
| RV-11 | For a documentation change, check that every criterion of the old text still exists in the new text (writer WR-2), and that a behavior or contract change updated its owner. Review a one-line documentation or citation correction with its parent change. | judgment | D-P7, D-P6 |
| RV-12 | Do not edit, stage, or commit the artifact under review; editing makes you a producer and ends your independence. | judgment | D-P14 |

## Review regime moved from AGENTS.md

This regime binds every reviewer. P-7e has this one home.

| ID | Task type | Input regime (order matters) | Withheld until a named step |
|---|---|---|---|
| P-7e | **review** | intent and anchors -> acceptance checks -> the artifact. A finding is proven by a run or a cited line. Reject only for correctness, safety, data loss, a contract or Core anchor violation, an out-of-scope write, or a derive output biased toward current code. Speculative guards and style go to proposals. | the producer's reasoning and ledger (read after the verdict) |

## Generality examples

These examples are nonnormative. RV-4 uses them. A finding names the concrete failure.

- A shared object gains a new owner field or a new approver field. Example failure: a Workspace record adds `approverId`, and later readers treat that field as authority.
- A tag or a label is used as an authority input. Example failure: a Thread tagged `admin` is admitted because of the tag.
- Core names a vendor, a client, or another product-specific detail. Adapter details stay in adapters. Example failure: a Core promise names one chat vendor's payload field.
