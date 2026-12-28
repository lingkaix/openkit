---
status: Accepted
id: agent_rules_entry_window
date: "2026-12-28"
level: L1
decider: LINE-Q (8d4401f6)
ruling: "c1eb1102"
discussion: "q-quota-1228/rules-window.md"
supersedes: none
---

# Load binding entry rules without truncation and keep one home per requirement

## Question

How can every agent load the binding entry rules without harness truncation while each requirement keeps one home?

## Options

- Keep every current `AGENTS.md` row in the entry file. Rejected because the file stays above the observed harness cut, so later sections never load.
- Delete process detail and leave no owner. Rejected because a moved requirement would become optional.
- Keep universally needed rules in the entry file and move detailed process, working-method, quality, verification, document-model, language, data, and toolchain rows to their existing role owners with a mandatory pointer for every user of that concern. Chosen.

## Criteria

Engineering Doctrine D-P2, D-P6, D-P9, D-P11, D-P12, D-P14, D-P15 and D-P18.

## Choice

The entry file keeps the safety baseline, authority, language exceptions, toolchain command surface, change levels, independent check, and effect authorization. Section P stays a compact routing section that names P-7a through P-7f by ID, name, and home. Task-type regimes other than review, briefs, and rule-check policy live in `docs/roles/coordinator.md`. The review regime P-7e lives only in `docs/roles/reviewer.md`. Working-method, code-quality, producer-close, data-boundary, and toolchain-change rules live in `docs/roles/builder.md`. Verification rules live in `docs/roles/test-author.md`. Document-model tables, same-change records, rule identity, directory guides, repository-text rules, and machine-checked document, story, and workflow rules live in `docs/roles/writer.md`. Every user of a moved concern reads that binding home, including readers who are not builders or test authors. RV-4 checks the three approved generality examples.

## Premises

1. A client that loads a limited number of instruction bytes, combined across nested `AGENTS.md` files, can hide later entry rules from its agents.
2. A named other file remains binding when the entry file tells every user of that concern to read it.
3. A moved row keeps its original applicability, force, and exceptions.

## Effects

- `AGENTS.md` keeps R-1, R-2, H-1, H-2, H-5, H-6, H-8, S-1, S-2, S-3, S-4, S-5, S-6, DA-1, T-1, T-3, DM-1, TC-2, P-2, P-5, P-6, P-18 and P-28, and routes R-3, R-4, DA-2, DA-3, DA-4, W-4, W-9, W-10, W-11, W-12, W-13, W-14, Q-2, Q-3, Q-5, Q-7, V-3, V-5, V-7, V-8, V-9, V-10, T-5, T-6, T-7, DM-2, DM-4, DM-7, DM-8, DM-9, K-1, K-2, K-3, TC-3, TC-4, P-7, P-7a, P-7b, P-7c, P-7d, P-7e, P-7f, P-9, P-10, P-11, P-12, P-13, P-15, P-20, P-25, P-26, P-29, P-30 and P-31 to their homes.
- `AGENTS.md` R-2 states that a routed rule ID binds in its home and that an agent reads that home whenever the rule's condition can apply. The DM-8, T-7, TC-4 and V-7 pointers and the matching role-file audience lines keep their original audiences, including reviewers of code-only changes, reports to the engineer, frozen installs and artifact downloads, and producers of documentation-only changes.
- `docs/roles/coordinator.md` holds P-7, P-7a, P-7b, P-7c, P-7d, P-7f, P-9, P-10, P-11, P-15, P-26, P-30 and P-31. CO-1 applies P-7 and P-31 from that home.
- `docs/roles/reviewer.md` holds P-7e. RV-4 checks a change against the three nonnormative generality examples.
- `docs/roles/builder.md` holds P-20, P-29, TC-3, TC-4, DA-2, DA-3, DA-4, W-4, W-9, W-10, W-11, W-12, W-13, W-14, Q-2, Q-3, Q-5 and Q-7.
- `docs/roles/test-author.md` holds V-3, V-5, V-7, V-8, V-9 and V-10. TA-7 cites V-5 in that home.
- `docs/roles/writer.md` holds the document-model tables, DM-2, DM-4, DM-7, DM-8, DM-9, P-12, P-13, P-25, R-3, R-4, T-5, T-6, T-7, K-1, K-2 and K-3.
- `docs/roles/README.md` points P-25, P-9, P-12 and W-12 at those homes.

## Reasoning

An entry file that every agent can load is useful only if each moved requirement stays binding. Routing in section P and a pointer beside each moved concern keep the home reachable without forcing every reader through every role file. Working-method, quality, and verification rows keep their original force in the role that already applies them, and every applicable reader is told to load that home.
