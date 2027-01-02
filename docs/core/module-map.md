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
| `goals` | Goals, their living boards, delegations and the Coordinator | `goals/` |
| `execution` | Runs a Worker Turn on a Host and settles its outcome; Automations | `runtime/`, `worker-environments/`, `context/` |
| `hosts` | Which Host may take part, and what it is ordered to keep | `hosts/` |
| `files` | Workspace Materials, and review and recovery of changed files | `files/` |
| `knowledge` | Notebooks, Sources, Proposals, retrieval and personal Memory | `knowledge/` |
| `gateway` | Model calls, tool servers, provider accounts and the usage record | `llm/`, `capability/`, `providers/`, `local-ai/` |
| `vault` | Secrets, and the grants that let a run use them | `vault/` |
| `channels` | The connection of a person's own program, and the messages between two agents that it carries | `channels/` |
| `supply` | The catalog of Skills, tool servers and plugins | `catalog/` |
| `agents` | The Agents that can work, and whether they are ready | `agents/` |
| `light-apps` | Light Apps and the Actions that they export | `generative-kernel/`, `generative-ui/` |
| `evaluation` | Candidate sets and human judgements | `evaluation/` |
| `config` | Authored configuration and its safe reload | `config/` |
| `diagnostics` | What an administrator can see about the state of the server | `diagnostics/` |
| `app-update` | The exchange with the host helper that updates the server | `app-update/` |
| `entry` | Health, search, attention, and the entry for outside agents | `entry/` |

Each owner module has its own directories (`auth/` holds `identity`, `runtime/` holds `execution`); the root of `apps/nanocore/src/` holds only server and operation platform code. The composition file decides. `storage/` holds the storage engine, the table schemas, and the Volume lifecycle binding in `apps/nanocore/src/storage/lifecycle-bindings-execution.ts`. That binding accepts erasure evidence for transition V7, including a proof from an earlier admitted Host epoch on the same receipt store.

## Rules Between Modules

- One operation has one owner. The start of the process stops when two modules offer the same operation, reader or check.
- A module gets the live object of another one as an argument from the composition. It does not reach into the other module for it.
- A module holds no database handle. All stored data goes through one path: a module registers its reads and writes as storage operations, and the storage worker checks the caller and runs each write in one transaction, together with the receipt that the operation declares and the audit event that it writes. `scripts/storage-path-baseline.json` lists the files that do not follow this yet; that list only shrinks. The operations of a module sit in its own directory, and `apps/nanocore/src/storage-worker-entry.ts` joins them.
- A package never imports an app, and the schema packages stay free of runtime code.
- Production code outside an owner uses its public entry files for both values and types. Directories of the same owner share their internals. The owner’s composition file builds the module, the worker entry assembles its storage operations, and `workspace-record-families.ts` imports its `*-copy.ts` hooks for backup and restore.
- Each entry serves a caller outside those roles. A storage implementation (`*-storage.ts`), a backend (`*-backend.ts`) or a file that only forwards exports cannot be an entry. The check rejects files consisting only of imports and re-exports, including a default export of a directly imported name, while a reviewer judges expressions such as `export default impl.read`.

[`module-map.json`](module-map.json) lists for each owner its directories, its entry files and the other owners that it uses, with paths relative to `apps/nanocore/src/`. An empty entry list keeps the directories private. An owner without an entry list is “not checked yet”: a reviewer checks its entries by hand. `storage/` and `lib/` are open to every owner and list the owners that they use themselves. `scripts/check-structure.mjs` compares both lists with the imports and refuses a line that is missing or no longer used. It also checks import cycles and shared decisions.

A new line under `uses` ties two owners together. Before you add one, ask whether the code belongs to the other owner, or whether the composition can pass in what it needs. To see who uses a file or a directory, run `pnpm check:structure --users <path>`.

`scripts/check-storage-path.mjs` guards the storage path and `scripts/check-package-boundaries.mjs` guards the packages.

## Files That Serve Several Owners

`docs/core/module-map.json` lists under `bridgeFiles` the files whose code still serves more than one owner. `scripts/check-structure.mjs` reads the list and refuses new functions and classes in these files. Put new code into a file of one owner. Remove a file from the list when you split it.

## Shared Files In The Root And In `storage/`

| Location under `apps/nanocore/src/` | Why the code is shared |
| --- | --- |
| [Source root](../../apps/nanocore/src/README.md) | The server starts the process, accepts requests and dispatches operations for all modules. |
| [Storage engine](../../apps/nanocore/src/storage/README.md) in `storage/` | The storage and file workers run operations for every owner and manage the Data Root. |
| [`storage/schema/`](../../apps/nanocore/src/storage/schema/README.md) | Owners share the TypeScript table definitions for the Core, User and Workspace databases. |
