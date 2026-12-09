---
status: Accepted
---
# Engineering Doctrine

## Purpose

`docs/engineering-doctrine.md` is the engineer's engineering intent document, paired with `docs/product-vision.md` for product intent. It turns the engineer's intent and key decisions into a sound, simple, maintainable system at low human cognitive cost. It holds intent only: premises, principles, ranked trade-offs, non-goals, control boundaries, and intent flow. Operational rules live in `AGENTS.md` and `docs/roles/`.

## Premises of the Method

- Human attention is scarce, so human control needs short, stable intent documents.
- Code is cheap for agents to replace; intent, boundaries, and user data are durable.
- Humans, coordinators, builders, reviewers, and unvalidated checks are all fallible.
- Each agent works in a bounded context that cannot hold the whole repository or history.
- Output follows input: clean premises yield clean designs; entangled code and noisy prose cause drift.
- Multiple harnesses and model families share only the repository; frontier quota is scarce.
- Processes crash, links drop, and atomicity stops at one local database; containers change rarely while agents and sandboxes churn.

## Principles

- **D-P1**: Derive designs from user needs, product premises, failure facts, and guarantees before reading code. Reading entangled code first biases agents toward current mechanisms instead of needs.
- **D-P2**: Match each agent's input—question, premises, anchors, and evidence—to its task. Same-family models give very different results because output follows input framing.
- **D-P3**: Fix outcomes, invariants, acceptance, and safety boundaries while leaving internal method to agents. Agent initiative inside the boundary is a goal that yields better designs from first principles, whereas prescribing steps blocks it and guessing intent causes drift.
- **D-P4**: Treat code as disposable, and preserve retained canonical records and authored configuration across upgrades under their accepted continuity and cutover rules (Core owns the exceptions), using closed-core, open-extension shapes. Agents rewrite code cheaply, whereas lost data or shims carry lasting cost.
- **D-P5**: Use minimum states on real paths, gate heavy actions on quiescence, and weight agents and compute. Heavy actions on active objects force all-pairs concurrency and multiply defects.
- **D-P6**: Give every durable fact one writer and one home: Core prose for concepts, structured artifacts for contracts. Duplicate prose specifications never fail a build and always drift.
- **D-P7** `[PROPOSAL]`: Keep intent documents, Core prose, contracts, and boundary tests sufficient to rebuild without code, checked as a sampled audit question rather than a gate; when an audit selects it, the coordinator assigns a bounded clean-room rebuild to a fresh reader who gets the contract corpus only. A clean-room rebuild tests whether the source of truth stays complete after retiring prose specifications without blocking delivery.
- **D-P8**: Hide internals behind deep modules with narrow public seams and isolated effect domains. Clear seams and isolated effects guide bounded-context agents better than long prompts.
- **D-P9**: Keep active rules in current files, and record reasons, rejected options, and discussions in append-only records. Agents need the current source of truth directly, while future changes need reasons.
- **D-P10** `[PROPOSAL]`: Record the product and environment assumptions behind each decision so changes flag dependents for review. Decisions go stale silently when hidden assumptions change.
- **D-P11**: Enforce repository-wide invariants and recurring error guards with harness-neutral CI checks, leaving local judgment free. No single context sees the whole repository over time, so prose-only global rules erode.
- **D-P12**: Keep agent-facing prose only when no check enforces it and ablation shows removing it hurts results. Extra prose and coined terms waste context and invent obligations.
- **D-P13**: Verify units early in fast, disposable environments with checks proven to fail on real defects. Slow feedback causes guessing, late gates hide causes, and unvalidated checks mislead.
- **D-P14**: Check consequential work with an independent agent—across model families when risk warrants—not fixed chains. Single passes and same-family checks repeat blind spots, so producers never accept consequential work.
- **D-P15**: When authorization, secrets, data safety, or external effects are uncertain, fail closed, bound waits, and report unknown outcomes. Guessing after faults leaks secrets, duplicates effects, or traps resources.
- **D-P16**: When fixes on one premise fail repeatedly, stop patching and test or reframe the premise itself. Repeating surface fixes on a false premise adds complexity without solving the root cause.
- **D-P17**: Run governance changes as pilots with pre-registered measures, and use those measures to judge the process, never workers. Unpiloted rules add ceremony without proven gain, while worker-facing targets trigger Goodhart gaming.
- **D-P18**: Maintain the process, rules, and stored information like code through mechanical sweeps inside the workflow, periodic cross-family audits reported directly to the engineer, and owned, verified closures. Standing coordinators share progress pressure and anchoring, so only scheduled sweeps and fresh inquiry catch slow drift and high-value improvements.

## Ranked Trade-offs

1. **Safety, authorization, and user data over availability:** Fail closed on uncertainty (`D-P15`).
2. **Delivery over cleanup, and cleanup over governance experiments:** Experiments never block a release.
3. **Asking the engineer at real trade-offs over guessing:** Pause and ask when ranked goals conflict or authorization is missing.
4. **Real-use simplicity over rare concurrent edges:** Refuse heavy actions on active objects via quiescent gates (`D-P5`).
5. **Data continuity over clean breaks; deletion over shims:** Preserve retained records and authored configuration under their continuity rules; delete obsolete code directly (`D-P4`).
6. **CI checks over prose globally; judgment over playbooks locally:** Enforce global invariants mechanically (`D-P11`).
7. **Essential protocol proofs over raw line cuts:** Keep crash and stop evidence while pursuing the mission to halve unneeded state machinery.

## Non-goals

- Prose `Spec` files duplicating schemas, transition tables, protocols, or conformance tests.
- Delete, overwrite-restore, or heavy maintenance on active containers when a quiescent gate works.
- Deprecated shims, wrapper facades, or dual writes for co-released first-party code.
- Vendor-specific harness hooks that miss other agent runtimes.
- Mandatory TLA+ models or fixed multi-role sign-offs regardless of risk.
- File-length limits, complexity scores, or escalation counts as worker targets.
- `[PROPOSAL]` Forcing intent, principles, or rationale into rigid schemas where short prose carries the meaning.

## Who Controls What

The engineer owns `docs/product-vision.md` and `docs/engineering-doctrine.md`, and sets four boundaries: **goals**, **invariants**, **resources**, and **irreversible operations**. Agents propose edits; only the engineer approves them.

- **L2 — Engineer (irreversible or direction-changing):** Approves the two intent documents, Core anchors, persisted formats, strict exceptions, final releases, and `[PROPOSAL]` trade-offs between ranked goals.
- **L1 — Primary / Coordinator with independent check (cross-unit, reversible before release)** `[PROPOSAL]`: Shapes inputs, integrates units, updates contracts and CI checks within Core anchors, and publishes prereleases only under an explicit engineer grant.
- **L0 — Executing agent (local, cheap to reverse):** Chooses internal design, code, refactors, probes, and unit tests inside assigned paths and invariants without asking.

Uncertain authorization or strict risk stops the action at once. Failed premises or out-of-scope trade-offs go to the engineer with evidence and a recommendation; human judgment at real forks is a goal of delegation.

## How Intent Flows Down

Vision and doctrine -> `AGENTS.md` and roles -> Core anchors -> structured contracts and checks -> code; decisions record changes to any layer.

1. **Vision and Doctrine (`docs/product-vision.md`, `docs/engineering-doctrine.md`):** Engineer-owned intent documents; most stable.
2. **Governance (`AGENTS.md`, `docs/roles/*.md`):** Ablation-tested general rules and per-role contracts.
3. **Core Anchors (`docs/core/*.md`):** Durable concepts, boundaries, and cross-module invariants code cannot state.
4. **Structured Contracts and Checks:** Single-home schemas, transition tables, wire definitions, boundary tests, and CI ratchets.
5. **Code:** Disposable realization; Git and running systems prove implementation fact, never design authority.
6. **Decisions (`docs/decisions/` in repo; same type in private store for fleet rulings):** Amendment records with no normative text of their own; each names the units it changes, lands in the same change, and logs reasons, rejected options, and `[PROPOSAL]` premises.

Upper layers change more slowly than lower layers. `[PROPOSAL]` Every rule in `AGENTS.md`, role files, and CI traces up to a principle or section of either intent document (product vision or doctrine) (orphans are deletion candidates); every principle traces down to an anchor, rule, or check (ungrounded principles mark gaps).
