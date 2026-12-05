---
id: supply-a-workspace-repository
kind: story
owner: test-author
level: L1
enforced_by: []
premises: []
status: pending
title: Give a workspace a public Git repository
persona: Workspace member asking a prepared Worker to inspect a public project
entrypoint: web
default_tool: playwright
timeout_seconds: 900
requires_real_provider: true
requires_real_codex: false
anchors:
  - unresolved:docs/core/agent-supply.md
  - legacy:docs/specs/20260704-workspace_data_source_catalog.md
  - legacy:docs/specs/20260704-task_mode_worker_delegation.md
---

## Intent

Ask: Give this workspace the project at the named public repository and branch, then have the Worker tell me what the project does based on its README.

## Starting World

Story status note: pending. The actor has Workspace configuration authority and a prepared generic Worker with Git read access. The supplied repository has a known public branch with distinctive README content.

## Outcome Predicates

- Channel outside-in, tier required. The Workspace shows the attached repository as available for new work and the Worker reports the project's purpose from its README.
- Channel inside-out, tier required. The worktree used by the Turn identifies the exact immutable commit on the selected branch and the Workspace catalog entry that owns it.

## Perturbations

The named branch can advance after attachment. A later explicit refresh can select the new commit without changing the evidence from the original Turn.

If later source Policy blocks new work, the refusal names the operator recovery. The operator can remove the attachment in Settings → Configuration and reload configuration. A new Task without the repository can then proceed under current Policy.

## Integrity Invariants

The same Worker works from the supplied Workspace repository without a deployment configuration edit or image preparation. The Workspace attachment grants only a read-write worktree under the existing Git read Policy.

## Failure Triage Notes

Capture the Workspace configuration result and the Turn's source and Git read diagnostics. Compare the catalog entry and the admitted commit with independently observed source facts.
