---
status: Accepted
id: core_work_documents_state_promises
date: "2026-12-25"
level: L1
decider: Documentation truth sprint primary
ruling: "SUPERVISOR brief docs-truth-sprint-1224: documents agree with the code, and Core states the promise, not the mechanism; RESUME of 2026-12-25 orders the Core documents first"
discussion: "Reading of seven Core documents about work, knowledge and interfaces against the Keep Test and the tree"
supersedes: none
---
# The Core documents about work and interfaces lose mechanism, plans and gone names

## Question

Seven Core documents named specifications that no longer exist, products and labels that the tree does not have, plans, one open question and mechanism that belongs to code. What stays?

## Options

- Point the old names at other documents. Rejected. Most of them have no successor, because the rule already stands in the Core text beside the name.
- Move the mechanism into module guides. Rejected. The code and its tests already own it, and a second copy goes out of date.
- Delete the names, plans and mechanism, and say the rule behind them in plain words. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P9 and D-P12; the Keep Test and the Aspect File Standard of `docs/core/README.md`; `AGENTS.md` DM-1, DM-4 and DM-8; the rule of `docs/core/AGENTS.md` against open questions.

## Choice

A Core document names no specification, no release label, no product that the tree does not have and no internal step ID. Lists of related documents go, because the opening of each document and the term index route the reader. Example mappings for deployments go, because no one keeps them true.

Three numbered promises change only their words. A-PRT-67 loses a sentence that described the present code. A-EVO-1 and A-EVO-7 state the rule about archived clauses in words instead of an internal rule ID. Their obligations and tiers stay.

The open question about busy loops leaves the Core text. It goes to the engineer as an open decision.

## Premises

1. The tree contains no E2B integration, no action named "New Shard + Worker", and no document named Internal Agent Runtime specification or Evaluation Foundation specification.
2. No link in the tree points to a removed section.

## Effects

- `docs/core/communication.md`: "Client To Core Projection", "Capability Discovery Projection", "Common Channel Contract", "Notification Boundary", "Active-Turn Input Projection", "Stream Cursor Projection", "Agent Communication Directions", "Workspace Plane", "Artifact Plane", "Deployment Projections", "Transport Independence", "Audit" and the list of related documents.
- `docs/core/architecture.md`: "Compute And Harness Neutrality", the rule for a kernel fact in "Core", "Agent Adapter" and the relationships to other aspects.
- `docs/core/core-concepts.md`: "Turn", "Cardinalities", the relationships to other aspects and the list of related documents.
- `docs/core/work-model.md`: the opening, "Default Workflow Setup", "Active Work Semantics", "Judgement And Candidate Set", the invariants about a personal Workspace and about a new Worker, and the relationships to other aspects.
- `docs/core/knowledge.md`: "Knowledge Base Files" and the invariant about one notebook page contract.
- `docs/core/protocol.md`: A-PRT-67 loses the sentence about the present code.
- `docs/core/contract-evolution.md`: A-EVO-1 and A-EVO-7.

## Reasoning

A name without a home sends each reader on a search that ends nowhere, and a described mechanism ages with the first change of the code. The promise survives both.
