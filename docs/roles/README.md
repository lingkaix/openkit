# Agent Roles

One harness-neutral contract per role. Roles are capabilities, not a pipeline. A role file holds only what differs from root `AGENTS.md`; each rule row has an ID, an enforced-by value, and a trace (P-25 in `docs/roles/writer.md`).

| Role | Question it answers | Minimum tier |
|---|---|---|
| [researcher](researcher.md) | What does independent external evidence say? | standard, with web access |
| [test-author](test-author.md) | What failing check derives from the accepted behavior? | standard |
| [builder](builder.md) | What is the smallest coherent change inside the owned paths? | standard, or fast for bounded work (BU-2) |
| [writer](writer.md) | Is this text clear, consistent with the glossary, and free of filler, with every criterion intact? | standard |
| [reviewer](reviewer.md) | Is the actual result correct, complete, simple, and aligned with its owners? | the producer's tier or higher; another family for kernel, format, or safety work |
| [consultant](consultant.md) | Is the work worth doing, and is the route reasonable and feasible? | frontier |
| [coordinator](coordinator.md) | How does intent become delegated units, integrated results, and a running maintenance loop? | frontier |
| [auditor](auditor.md) | Which few changes most improve quality or speed across the whole system? | frontier, a family different from the coordinator's |

The primary is a position, not a role file. A primary can do any function above itself, except that it never accepts its own consequential work (P-18).

For one reviewed, current-model repository example per common work type, read [exemplars.md](exemplars.md) (W-12 in `docs/roles/builder.md`).

## Using a role

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| RL-1 | Dispatch a role with a structured brief (P-9 in `docs/roles/coordinator.md`) that names the role file. The agent reads AGENTS.md, then its role file, then the task (R-1). | to-build:brief-lint (field `role`) | D-P2 |
| RL-2 | No harness keeps a copy or adapter of a role. A runtime without the checkout gets the role file text inside its dispatch; that text is transient, not a maintained copy. | judgment | D-P6 |
| RL-3 | Model, family, and tier bindings live in the coordinator's private fleet file, not in the repository. | judgment | D-P6, PREM |

## Changing a role

| ID | Rule | Enforced-by | Traces to |
|---|---|---|---|
| RL-4 | Edit the role file. A role file ranks below AGENTS.md; resolve a conflict by correcting the role file. Adding or removing a role changes this index and its decision record in the same change (P-12 in `docs/roles/writer.md`). | to-build:decision-link | D-P6, D-P9 |
