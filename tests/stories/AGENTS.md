# L6 Story Artifact Guidelines

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- State the outcome. Do not describe actor steps or implementation shortcuts. Put setup, cleanup, and evidence requirements in explicit sections.
- Do not add a committed runner, adapter, or per-story command. A mechanical proof belongs at L3 or L4 with the owning app.
- If an L6 run finds a confirmed deterministic defect, add or request the lowest-layer L1-L5 regression test that can catch it.
