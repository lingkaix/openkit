---
status: Accepted
---
# Module Map

This document tells a reader which module owns a concern and where its code starts. It names the parts of the system, the owner modules of NanoCore, and the rules that keep them apart. It owns no product concept, no record shape and no behaviour: [Architecture](architecture.md) owns the layers, the aspect documents own the promises, and the code shows how each module works.

## Parts

| Part | Where | One responsibility |
| --- | --- | --- |
| NanoCore | `apps/nanocore` | The Core server: every decision, record and public entry |
| Web | `apps/web` | The browser workbench, a client of the public API |
| NanoHost | `apps/nanohost` | Keeps the Sandboxes, images and volumes that Core orders on one compute node |
| Worker Shim | `packages/worker-shim` | Runs inside a Sandbox and drives one native agent runtime for Core |
| Pi runtime host | `packages/pi-runtime-host` | Runs the Pi agent runtime under the Worker Shim |
| Contracts | `packages/protocol`, `packages/app-api-schemas`, `packages/worker-protocol`, `packages/config-schema` | Shared schemas: public records, App API operations, messages between Core and Workers, authored configuration |
| Shared libraries | the other directories of `packages` | Policy evaluation, file storage, retrieval, the client of the App API, and generated catalogs; [the package guide](../../packages/README.md) lists them |

## Owner Modules Of NanoCore

A running NanoCore is a list of owner modules. `apps/nanocore/src/composition/modules.ts` creates them in dependency order and is the complete list; each module has one file beside it that shows what it offers and which code it uses. Start there when you look for the owner of a behaviour.

| Module (`composition/`) | One responsibility | Code starts in (`apps/nanocore/src/`) |
| --- | --- | --- |
| `identity` | People, sessions, access tokens and memberships | `auth/` |
| `policy` | Whether a subject may perform an operation now, and the record of that decision | `policy/` |
| `workspace` | The life of a Workspace: creation, sharing, export, backup, restore and deletion | `workspace/` |
| `history` | Threads, Turns, Items, their events, Artifacts, and requests that wait for a person | `history/` |
| `turns` | The commands on a Turn: start, stop, steer | `turns/` |
| `conversations` | Messages of a person, and where each of them goes | `conversation/` |
| `assistant` | The conversations that Core answers itself | `internal-agents/`, `administration/` |
| `goals` | Goals, their Plans and the Coordinator | `goals/` |
| `execution` | Runs a Worker Turn on a Host and settles its outcome; Automations | `runtime/`, `worker-environments/`, `context/` |
| `hosts` | Which Host may take part, and what it is ordered to keep | `hosts/` |
| `files` | Workspace Materials, and review and recovery of changed files | `files/` |
| `knowledge` | Notebooks, Sources, Proposals, retrieval and personal Memory | `knowledge/` |
| `gateway` | Model calls, tool servers, provider accounts and the usage record | `llm/`, `capability/`, `providers/`, `local-ai/` |
| `vault` | Secrets, and the grants that let a run use them | `vault/` |
| `supply` | The catalog of Skills, tool servers and plugins | `catalog/` |
| `agents` | The Agents that can work, and whether they are ready | `agents/` |
| `light-apps` | Light Apps and the Actions that they export | `generative-kernel/`, `generative-ui/` |
| `channels` | Outside conversations and notifications | `channels/`, `notifications/` |
| `evaluation` | Candidate sets and human judgements | `evaluation/` |
| `config` | Authored configuration and its safe reload | `config/` |
| `diagnostics` | What an administrator can see about the state of the server | `diagnostics/` |
| `app-update` | The exchange with the host helper that updates the server | `app-update/` |
| `entry` | Health, search, attention, and the entry for outside agents | `entry/` |

Each owner module has its own directories (`auth/` holds `identity`, `runtime/` holds `execution`); the root of `apps/nanocore/src/` holds only server and operation platform code, and `storage/` holds only the storage engine and table schemas. The composition file decides.

## Rules Between Modules

- One operation has one owner. The start of the process stops when two modules offer the same operation, reader or check.
- A module gets the live object of another one as an argument from the composition. It does not reach into the other module for it.
- A module holds no database handle. All stored data goes through one path: a module registers its reads and writes as storage operations, and the storage worker checks the caller and runs each write in one transaction, together with the receipt that the operation declares and the audit event that it writes. `scripts/storage-path-baseline.json` lists the files that do not follow this yet; that list only shrinks. `apps/nanocore/src/storage-operations/` lists the registered operations of each module, and `apps/nanocore/src/storage-worker-entry.ts` joins them.
- A package never imports an app, and the schema packages stay free of runtime code.

`scripts/check-storage-path.mjs` guards the storage path, `scripts/check-package-boundaries.mjs` guards the packages, and `scripts/check-structure.mjs` guards import cycles and shared decisions. No check finds an import that goes past the entry of another module inside NanoCore; a reviewer looks for it.

## Files That Serve Several Owners

`docs/core/module-map.json` lists under `bridgeFiles` the files whose code still serves more than one owner. `scripts/check-structure.mjs` reads the list and refuses new functions and classes in these files. Put new code into a file of one owner. Remove a file from the list when you split it.

## Shared Files In The Root And In `storage/`

These files stay in the root of `apps/nanocore/src/` or in `storage/` because more than one owner uses them. Each row names the reason.

| File | Reason |
| --- | --- |
| `apps/nanocore/src/api-errors.ts` | HTTP error mapping used by every route |
| `apps/nanocore/src/app.ts` | builds the HTTP application for every module |
| `apps/nanocore/src/audit-events.ts` | records Audit events for every owner |
| `apps/nanocore/src/bounded-read-text.ts` | bounded text reads shared by operations and tools |
| `apps/nanocore/src/browser-origin.ts` | browser origin rule of the App listener |
| `apps/nanocore/src/evidence-paging.ts` | shared paging of evidence reads |
| `apps/nanocore/src/http-server-options.ts` | receive and idle deadlines of the App listener |
| `apps/nanocore/src/index.ts` | starts and stops the process |
| `apps/nanocore/src/main-loop-observer.ts` | observes main-loop delay of the process |
| `apps/nanocore/src/mcp-stateless-http.ts` | stateless HTTP framing of the MCP entry |
| `apps/nanocore/src/nanohost-listener.ts` | HTTP/2 listener for a NanoHost |
| `apps/nanocore/src/native-listener-tls.ts` | TLS of the native listeners |
| `apps/nanocore/src/openapi-validation.ts` | validates App API payloads against OpenAPI |
| `apps/nanocore/src/openapi.ts` | source catalog of the App API routes |
| `apps/nanocore/src/openkit-operator.ts` | command for a stopped server |
| `apps/nanocore/src/openkit-restore.ts` | restore command for a stopped server |
| `apps/nanocore/src/operation-admission.ts` | admits every public operation |
| `apps/nanocore/src/operation-contract.ts` | shared operation contract types |
| `apps/nanocore/src/operation-error-core.ts` | shared operation error type |
| `apps/nanocore/src/operation-error.ts` | Workspace access denial and operation errors |
| `apps/nanocore/src/operation-invocation.ts` | runs every public operation after admission |
| `apps/nanocore/src/operation-json-routes.ts` | serves operations over HTTP |
| `apps/nanocore/src/route-exposure.ts` | which routes a listener exposes |
| `apps/nanocore/src/search-text.ts` | shared search-text helper |
| `apps/nanocore/src/storage-worker-entry.ts` | joins storage operations of all owners |
| `apps/nanocore/src/telemetry-local-exporter.ts` | writes process telemetry files |
| `apps/nanocore/src/telemetry.ts` | records spans of requests and process stages |
| `apps/nanocore/src/tool-input.ts` | shared Tool JSON Schema and argument errors |
| `apps/nanocore/src/workspace-record-families.ts` | backup copies the records of all owners |
| `apps/nanocore/src/storage/atomic-file-write.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/boot-preparation.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/cold-databases.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/content-body.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/control-store-config.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/control-store-input.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/control-store-worker-error.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/control-store.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/core-journal-codecs.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/core-write-entry.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/core-write-operation-table.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/core-write-outcomes.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/core-write-time.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/core-write-types.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/db.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/file-reserve.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/file-worker-client.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/file-worker-entry.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/file-worker-error.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/file-worker-protocol.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/fs-layout.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/immutable-content-read.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/layout-report.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/lifecycle-binding.ts` | lifecycle commit engine shared by owner binding files |
| `apps/nanocore/src/storage/lifecycle-bindings-agents.ts` | lifecycle bindings of the agents owner, kept with the commit engine |
| `apps/nanocore/src/storage/lifecycle-bindings-execution.ts` | lifecycle bindings of the execution owner, kept with the commit engine |
| `apps/nanocore/src/storage/lifecycle-bindings-history.ts` | lifecycle bindings of the history owner, kept with the commit engine |
| `apps/nanocore/src/storage/lifecycle-bindings-hosts.ts` | lifecycle bindings of the hosts owner, kept with the commit engine |
| `apps/nanocore/src/storage/lifecycle-bindings-tasks.ts` | lifecycle bindings of the turns owner, kept with the commit engine |
| `apps/nanocore/src/storage/lifecycle-bindings-workspace.ts` | lifecycle bindings of the workspace owner, kept with the commit engine |
| `apps/nanocore/src/storage/lifecycle-commit-p03.ts` | lifecycle commit engine shared by owner binding files |
| `apps/nanocore/src/storage/migrate.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/schema/artifact-reviews.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/audit-events.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/better-auth/index.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/capability-usage-ledger.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/evaluation-candidate-sets.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/evidence-bundles.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/execution-journal.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/generative-presentations.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/goals.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/index.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/knowledge.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/mcp-tool-schema-snapshots.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/nanohost-transport-tokens.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/permission-decisions.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/runtime-evidence.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/scheduler-admission-entries.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/scheduler-execution-attempts.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/server-settings.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/vault-grants.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/vault-injection-plans.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/vault-injection-receipts.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/vault-references.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/vault-use-records.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/work-product.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/worker-turn-checkpoints.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/workspace-apply-plans.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/workspace-apply-results.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/workspace-filesystem-staging.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/workspace-materials.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/workspace-membership.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/workspace-reconciliation-records.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/workspace-sync-records.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/schema/workspace-work-inputs.ts` | Drizzle table definition of a stored record |
| `apps/nanocore/src/storage/storage-caller.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/storage-operation-refusal.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/storage-owner.ts` | shared storage-owner wire used by several owners |
| `apps/nanocore/src/storage/storage-refusals.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/storage-worker.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/stored-trees.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/until-stored.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/user-database.ts` | storage engine, worker, layout, or table definition used by every owner |
| `apps/nanocore/src/storage/workspace-copy.ts` | shared Workspace copy abstraction used by several owners |
| `apps/nanocore/src/storage/workspace-path-segment.ts` | shared Workspace path segment used by several owners |
| `apps/nanocore/src/storage/workspace-sharing-codecs.ts` | shared Workspace sharing codecs used by several owners |
| `apps/nanocore/src/storage/workspace-target.ts` | storage engine, worker, layout, or table definition used by every owner |
