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
| `policy` | Whether a subject may perform an operation now, and the record of that decision | `policy/`, `auth/operation-authorizer.ts` |
| `workspace` | The life of a Workspace: creation, sharing, export, backup, restore and deletion | `workspace-operations.ts`, `workspace-lifecycle-service.ts`, `workspace/` |
| `history` | Threads, Turns, Items, their events, Artifacts, and requests that wait for a person | `runtime/work-history.ts`, `runtime/gate.ts`, `artifact-operations.ts` |
| `turns` | The commands on a Turn: start, stop, steer | `runtime/turn-admission.ts`, `runtime/turn-steer.ts` |
| `conversations` | Messages of a person, and where each of them goes | `conversation/` |
| `assistant` | The conversations that Core answers itself | `internal-agents/` |
| `goals` | Goals, their Plans and the Coordinator | `runtime/goal-commands.ts`, `internal-agents/goal-coordinator.ts` |
| `execution` | Runs a Worker Turn on a Host and settles its outcome; Automations | `runtime/` |
| `hosts` | Which Host may take part, and what it is ordered to keep | `auth/nanohost-*`, `runtime/nanohost-*` |
| `files` | Workspace Materials, and review and recovery of changed files | `workspace-materials.ts`, `runtime/workspace-sync-operations.ts`, `storage/artifacts/` |
| `knowledge` | Notebooks, Sources, Proposals, retrieval and personal Memory | `knowledge/` |
| `gateway` | Model calls, tool servers, provider accounts and the usage record | `llm/`, `capability/`, `providers/`, `local-ai/` |
| `vault` | Secrets, and the grants that let a run use them | `vault/` |
| `supply` | The catalog of Skills, tool servers and plugins | `catalog/` |
| `agents` | The Agents that can work, and whether they are ready | `agents/` |
| `light-apps` | Light Apps and the Actions that they export | `generative-kernel/`, `generative-ui/`, `action-operations.ts` |
| `channels` | Outside conversations and notifications | `channels/`, `notifications/` |
| `evaluation` | Candidate sets and human judgements | `evaluation/` |
| `config` | Authored configuration and its safe reload | `config/` |
| `diagnostics` | What an administrator can see about the state of the server | `diagnostics/` |
| `app-update` | The exchange with the host helper that updates the server | `app-update/` |
| `entry` | Health, search, attention, and the entry for outside agents | `remote-mcp-routes.ts`, `attention.ts`, `app-search.ts` |

A directory is a place to start, not a boundary: `runtime/` and `storage/` hold code of several modules. The composition file decides.

## Rules Between Modules

- One operation has one owner. The start of the process stops when two modules offer the same operation, reader or check.
- A module gets the live object of another one as an argument from the composition. It does not reach into the other module for it.
- A module holds no database handle. All stored data goes through one path: a module registers its reads and writes as storage operations, and the storage worker checks the caller and runs each write in one transaction, together with the receipt that the operation declares and the audit event that it writes. `scripts/storage-path-baseline.json` lists the files that do not follow this yet; that list only shrinks. `apps/nanocore/src/storage-operations/` lists the registered operations of each module, and `apps/nanocore/src/storage-worker-entry.ts` joins them.
- A package never imports an app, and the schema packages stay free of runtime code.

`scripts/check-storage-path.mjs` guards the storage path, `scripts/check-package-boundaries.mjs` guards the packages, and `scripts/check-structure.mjs` guards import cycles and shared decisions. No check finds an import that goes past the entry of another module inside NanoCore; a reviewer looks for it.

## Files That Serve Several Owners

`docs/core/module-map.json` lists under `bridgeFiles` the files whose code still serves more than one owner. `scripts/check-structure.mjs` reads the list and refuses new functions and classes in these files. Put new code into a file of one owner. Remove a file from the list when you split it.
