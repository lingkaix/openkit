# Private Administration Entry

This directory owns the private administration conversation entry and its fixed model-visible Tool assembly. It reuses the shared Internal Agent Loop and existing Core operation owners; it does not own configuration, Worker environment, approval, authentication, or storage effects.

## Boundaries

- Admit only the current user's `administration` Thread in that user's owner-only personal Workspace.

- Exact admission and partial-state probes use current scoped Thread and Turn reads rather than listing unrelated history. Turn probes still validate the current parent and selected retained history; only definite selected absence is normalized, while the outer recovery classifier remains best effort.

- Recheck current deployment-administrator authority at entry and before every Tool closure. The model never receives token material.

- Keep the exact Tool order in `administration-tools.ts`. Configuration read and schema Tools expose the registered Server Agent family and editable Provider/Gateway catalog fields. Agent discovery returns exact file identities and revisions for image preparation.

- Agent configuration detail reads its allowlisted fields and `sandbox.network` from the same current validated registered source as `expectedRevision`. The loaded snapshot version and hash remain separate observations. Network inspection excludes filesystem grants, credential declarations, permissions, extensions and raw source text. It supports [Git-read diagnosis](legacy:docs/specs/20260922-delegated_worker_policy_maintenance.md#first-registered-target-and-action) and grants no effect authority. A delegated application has its own finite Policy check: `config/worker-git-read-delegation.ts` decides whether a loaded statement of the Server Policy covers the candidate, and `config/worker-git-read-repair.ts` proves the failed Turn and prepares the correction. `config/configuration-apply.ts` applies it like every other candidate.

- Assemble the fixed administration role text from `../internal-agents/builtin-prompts.ts` with current server-authored private Workspace and Thread identifiers for each run. Tool definitions remain the exact entry-owned set and are passed separately to the shared loop.

- Pass that same assembled prompt and ordered Tool set to `withTurnModelCapture` before the loop. Its Core `env.bound` observation retains the exact injected NanoCore build revision (or `unknown`), Workspace identity, prompt digest and Tool name/input-schema digests even with full I/O capture off; prompt text, schemas and descriptions stay out of the row. Required retention failure stops the run through the existing administration failure path.

- Environment Tools are injected from their operation owner and remain list, status, prepare, and recover only. Preparation uses the actual current administration Turn and the shared immutable Agent configuration candidate service; it validates the exact file revision and publishes authored/resolved Artifacts without applying them. Activation and purge stay on human-confirmed public commands. Catalog application uses `POST /api/app/operations/administration.configuration-apply` after human review of the exact candidate digest; its outcome is an Artifact of the Thread that prepared the candidate, shown in the Turn that works there or in a completed Turn of its own, so the conversation tells an applied candidate from one that waits. Provider/Gateway application is never a model Tool.

- `nanohost.runtime-target` is the ninth fixed Tool. It reuses `readConfiguredNanoHostRuntimeTargetStatus` with the definition-derived public JSON operation, selects that exact definition even when the administration table grows, accepts only an empty object, and never infers unreadiness from Provider catalog or Worker environment absence. The result is Core's stored projection at `observedAt`, not a live host probe. NanoHost is the execution host, not an LLM Provider.

- Persist ordinary Turn and Item records. Do not introduce a private run ledger, Worker lease, shell, Docker socket, or arbitrary MCP/Skill surface.

## Verification

Run the focused administration tests together with `internal-agent-loop.test.ts`, then the NanoCore package checks described in the [source guide](../README.md).
