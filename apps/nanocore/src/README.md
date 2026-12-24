# NanoCore Source

This directory contains NanoCore's composition root and feature owners. `app.ts` mounts middleware and concrete feature registrars; complete product behavior belongs in the nearest cohesive route, runtime, storage, provider, policy, or workspace owner.

## Entry Points

- `app.ts` composes middleware, authentication, shared process state, and feature registrars.

- `remote-mcp-routes.ts` serves `/mcp` for the agent that a person connects with a Token, after bearer authentication. `remote-mcp-tools.ts` makes the Tool list, the search and the contracts from the operation definitions, `remote-mcp-guide.ts` holds what an agent reads about working here, `remote-mcp-work-context.ts` adds what its Workspace holds, and `remote-mcp-audit.ts` records each request. `callableOperations` in `operation-admission.ts` decides what an agent finds, with the decision that a call gets. Every call goes through `services.invoke` with `delivery: 'model'` and `ingress: 'remote-mcp'`, so this entry has no authority of its own.

- An owner registers the commands that it runs by the server name of the approval; the Actions of Light Apps use `openkit-actions`.

- `conversation/message-files.ts` takes a message with its files in one body, as the second form of `conversation.submit`. It checks the message before the first byte of a file and again after the last one, and it uses the upload of `artifacts.ts` (`withUploadedFiles`), which Artifacts use too. The write that stores the message moves the verified files to its Turn (`runtime/turn-files.ts`), so an accepted message has all its files and a refused one leaves none. A repeat of an accepted message gets the first result from the JSON form and sends no bytes. The Assistant reads the text of the files up to one limit for the whole question; a Worker gets them in its Context Package. Run `src/conversation/files-with-a-message.contract.test.ts` after a change here.

- `action-operations.ts` finds and describes the Actions that the active Light Apps of a Workspace export, for a caller who may call them now. `action-calls.ts` runs one, or asks the person of the caller to approve it first; `runtime/action-approval-operations.ts` stores that request. `policy/action-conditions.ts` reads the Policy statements that prohibit Actions or ask for an approval.

- `index.ts` owns process boot and shutdown.

- `http-server-options.ts` owns the shared App HTTP/HTTPS receive deadlines and advertised/physical idle timeout margin; the private native HTTP/2 listener has no idle-close timer. `http-server-options.test.ts` checks both listener families and reproduces an unread reused request during a blocked server event loop.

- `telemetry.ts` owns default-on private stock-SDK request/lifecycle spans, one delta stage-duration histogram and the bounded exporter lifecycle; `telemetry-local-exporter.ts` serializes trace/metric requests into separate disposable JSONL segments under one shared server-log cap. The existing live file reserve and reported filesystem capacity govern admission; unknown or low headroom drops telemetry. Optional external export and total SDK disablement remain independent of canonical work, audit and evidence.

- `openapi.ts` owns the explicit App API source catalog. Its checked route bindings supply runtime registration and retained route guards; the OpenAPI document is a downstream projection. Route coverage has no blanket internal-path exclusion. At this revision, the 357-entry access catalog has no Workspace-scope registration with deployment-admin authentication, so the retained Workspace administrator intersection is unreachable.

## Supporting Directories

- `composition/files.ts` lists a staged Workspace Review, and names the Thread when this caller can see the Turn that produced the Artifact. It also lists a recovery that still needs a person. That row opens the recovery list and can abandon the record. Resume, staging and quarantine stay off the row, because those commands refuse a capture that is still waiting. `app.search` finds the text of a continuation summary the same way as a message. A status note has no text, so search does not return it as one.

- `capability/` owns capability-call and usage-ledger operations.

- `context/` owns LLM context projection and its projection policy.

- `diagnostics/` owns product-safe setup and runtime diagnostic projections.

- `knowledge/` owns OKF validation, the Git notebook publisher and bounded Knowledge Manager query and maintenance adapters. Native `knowledge.ask` and Worker `knowledge_ask` use one model-backed role and retain the asker's query context. The separate role Turn owns model usage; the asking capability call retains delivered answer bytes. Fixed-base virtual editing uses the existing Proposal and Review owners. The existing execution scan asks for maintenance once each UTC day when `knowledgeMaintenance.schedule.enabled` is on; the setting defaults to false and grants no publication delegation.

- `policy/` adapts product approval gates and permission decisions while canonical authorization semantics remain in `@openkit/policy-kernel`.

- `docker/` contains source-adjacent contract tests for application and worker container assets.

- `test-support/` contains shared test fixtures only.

- `lib/` contains the existing app-local stores and simulator; do not expand it with new general helpers, and place new behavior with its concrete owner.

## Boundaries

- Keep authentication and middleware order in `app.ts`; do not move product handlers back into the composition root.

- Keep one complete route lifecycle in one feature module when practical, and pass only concrete dependencies that the module cannot import from its real owner.

- Keep protocol and App API schemas in their owning packages; NanoCore validates and executes those contracts rather than defining parallel DTOs.

- Keep runtime execution under `runtime/`, persistence and recovery under `storage/`, provider configuration under `providers/`, authentication under `auth/`, and secret material mechanics under `vault/`.

- Do not add controller, service, repository, façade, dependency-container, or compatibility layers unless they remove demonstrated complexity across multiple real consumers.

## Change Workflow

Read [the NanoCore package guide](../README.md), the repository `AGENTS.md`, and the nearest directory README before editing. Characterize behavior before moving a route or ownership boundary, keep registration order stable, and separate semantic repairs from mechanical extraction.

## Verification

```bash
pnpm --filter @openkit/nanocore run typecheck
pnpm --filter @openkit/nanocore run lint
pnpm --filter @openkit/nanocore run test
pnpm --filter @openkit/nanocore run build
```

Run `openapi:generate` and `openapi:validate` whenever a documented App API operation or schema projection changes.
