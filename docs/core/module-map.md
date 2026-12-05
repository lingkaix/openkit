---
status: Accepted
---
# Module Map

This document records the current NanoCore and NanoHost module projection used by the v0.2.1 convergence baseline. It makes present implementation boundaries visible; it does not move ownership, approve present coupling, or create a new runtime mechanism. The machine-readable projection is `docs/core/module-map.json`, and `scripts/check-module-deps.mjs` is its executable check.

This document does not own product behavior, object lifecycle, wire contracts, storage formats, or the target design of later convergence slices. Those decisions remain with their existing Core aspects and accepted owners.

## Module Inventory

| Module | Present responsibility assigned in this projection | Owned convergence objects |
| --- | --- | --- |
| M1 ProtocolAndDbKernel | Shared protocol, canonical encoding, database opening, durable file, identity, and control-store kernel code. | None in the object map. |
| M2 WorkspaceOwner | Workspace lifecycle, membership, deletion, recovery, synchronization, capture, quarantine, and Workspace persistence. | O01-O08 Workspace objects. |
| M3 TurnAndSessionOwner | Turn, Thread, AgentSession, pending request, checkpoint, Goal, recurring-work, and server-work coordination. | O09-O15 and O46 Turn, session, and recurring-work objects. |
| M4 SchedulerAndAttemptOwner | Scheduler queue entries, execution attempts, Worker backend sessions, Worker control, dispatch, and execution grants. | O16-O18 and O20-O22 scheduler, attempt, and Worker objects. |
| M5 CloseoutCoordinator | Execution journals, command-request evidence, closeout, restart recovery, administrator cleanup, and the data-root lock. | O35-O38 journal, idempotency, lock, and quarantine objects. |
| M6 SandboxAndVolumeOwner | Sandbox incarnation, Harness, runtime binding, work-slot Volume attachment, drain, release, and purge state. | O24-O29 Sandbox, Harness, binding, and storage objects. |
| M7 TransportAndVaultOwner | NanoHost transport admission and dispatch, Host Epoch records, Vault references and grants, access tokens, and Harness Login authority. | O23 image settlements; O31-O34 RuntimeTarget and credential objects; O39-O45 Vault and access-token objects. |
| M8 HostEpochRuntime | The Rust NanoHost epoch coordinator and execution-host runtime. | None in the NanoCore object map. |
| M9 TableDrivenTestSupport | Test support, stock Host peers, fixtures, and owner-driven test builders. | None. |
| N1 ApplicationShellAndOperations | Root HTTP application composition, operations, artifacts, retrieval, and remote MCP routes. | None. |
| N2 AdministrationAndIdentity | Administrator operations, identity, authentication, authorization, and security policy adapters. | None. |
| N3 AgentAndCatalogServices | Agent setup, catalog, skill, and internal-agent product services. | None. |
| N4 AppUpdateAndProviderIntegration | Application update, external provider, and local AI integration services. | None. |
| N5 ChannelAndNotificationIntegration | External channel and notification product integrations. | None. |
| N6 ConfigurationAndContext | Runtime configuration and conversation context product services. | None. |
| N7 GenerativeProductSurface | Generative kernel and generative UI product surfaces. | None. |
| N8 KnowledgeAndRetrieval | Knowledge, memory, source, and retrieval services. | None. |
| N9 LlmGateway | LLM gateway, provider account, and model routing services. | None. |
| N10 PolicyAndCapability | Policy administration and capability accounting services. | None. |
| N11 BootAndDiagnosticsProductShell | Product boot configuration and diagnostic operator surfaces. | None. |
| N12 SharedProductUtilities | Shared product utilities outside the convergence kernel modules. | None. |

The JSON uses the object-map row names exactly rather than the shorter conceptual C1 nouns. N1-N12 are current non-kernel product-area projections derived from the existing top-level source layout; they are not target deep modules.
M5 supplies Create lookup selection, receipt consumption and retirement proof through its existing journal and recovery owners. M4 owns attempt and backend-session facts. M6 owns the exact Volume generation and storage transition. M7 carries the lookup and pins the store on the RuntimeTarget. M8 owns receipt file admission, settlement and retirement. M9 exercises the fixed Create carriage with an in-memory Host peer.

M6 selects a fresh or admitted Sandbox incarnation before effects. M4 persists that selection in the existing backend session. M5 correlates the original Create. M7 verifies incarnation and Epoch scope at carriage, and M8 holds the original reservation and stamps the provider labels. For a historical stop, M5 selects the admitted original occurrence, M7 checks the currently authenticated observer and the applied original fence, and M8 supplies the scoped physical observation. The covering release stays with the existing logical owners.

## Public Entry Points

The JSON projection lists each entry-point name, kind, path, and line. The checker validates that each cited file exists and that each cited line is inside that file. A file containing one listed public entry point is treated as a public entry-point file for dependency counting.

## Allowed Dependency Directions

The JSON field `allowedDependencies` uses `from` for the importing module and `to` for the imported module. A module may always use itself. The current TypeScript allowance is:

- M2, M3, M6, and M7 may import M1.
- M7 may import M3 for the Thread Login projection.
- M4 may import M1, M2, M3, M6, and M7.
- M5 may import M1, M2, M3, M4, M6, and M7.
- M9 may import M1 through M8 and N1 through N12 because it is test-only support.
- N1 through N12 may import M1 through M8.
- N1, the root application and operation-composition shell, may import N2 through N12.

No kernel module may import a non-kernel N module. Such edges are current implementation facts when present and are counted as `forbiddenEdges`. No peer dependency is allowed between M2, M3, M6, and M7 except the named M7 to M3 projection. No non-root product-area peer dependency is allowed between N2 and N12. M8 is outside the TypeScript import graph because NanoCore reaches it through the NanoHost transport rather than a TypeScript import.

## Check Semantics

The checker scans reusable `.ts` modules below `apps/nanocore/src`. It excludes declaration files and test entrypoint files whose names end in `.test.ts` or `.test-d.ts`; those test entrypoints are leaves rather than reusable modules. Test-support and fixture modules remain in the graph and can belong to M9. It reads static `import` and `export ... from` specifiers only, resolves relative specifiers including the TypeScript use of `.js` specifiers for `.ts` files, and ignores package, runtime, dynamic-import, and unresolved specifiers.

The checker prints `filesWithoutModule`, `filesInTwoModules`, `forbiddenEdges`, and `nonPublicCrossModuleImports` as JSON. An edge is definite only when the importer module set and target module set are disjoint. When a file belongs to several modules, an edge can have an internal explanation that the checker cannot disprove; the checker therefore keeps the edge counts as lower bounds and exposes the ambiguity through `filesInTwoModules`.

## Current Multi-Module Files

The current projection intentionally retains these overlaps because the inspected implementation shows cross-owner responsibility or because a product-area projection overlaps a kernel owner:

| File | Modules |
| --- | --- |
| `apps/nanocore/src/auth/access-token-lifecycle-codecs.ts` | M7, N2 |
| `apps/nanocore/src/auth/access-token-lifecycle-native.ts` | M7, N2 |
| `apps/nanocore/src/auth/access-token-store.ts` | M7, N2 |
| `apps/nanocore/src/auth/access-token-verification.ts` | M7, N2 |
| `apps/nanocore/src/auth/access-token.ts` | M7, N2 |
| `apps/nanocore/src/auth/nanohost-transport-admission.ts` | M7, N2 |
| `apps/nanocore/src/auth/nanohost-transport-codecs.ts` | M7, N2 |
| `apps/nanocore/src/auth/nanohost-transport-lifecycle.ts` | M7, N2 |
| `apps/nanocore/src/auth/nanohost-transport-native.ts` | M7, N2 |
| `apps/nanocore/src/auth/nanohost-transport-session.ts` | M7, N2 |
| `apps/nanocore/src/auth/nanohost-transport-sink.ts` | M7, N2 |
| `apps/nanocore/src/auth/nanohost-transport-token-store.ts` | M7, N2 |
| `apps/nanocore/src/auth/nanohost-transport-token.ts` | M7, N2 |
| `apps/nanocore/src/lib/store.ts` | M2, M3, N12 |
| `apps/nanocore/src/policy/test-support/e10-agent-fixture.ts` | M9, N10 |
| `apps/nanocore/src/runtime/cancelled-admission-checkpoint-cleanup.ts` | M3, M4, M5 |
| `apps/nanocore/src/runtime/turn-executor-factory.ts` | M3, M4, M5, M6, M7 |
| `apps/nanocore/src/runtime/worker-governance-turn-executor.ts` | M3, M4, M6 |
| `apps/nanocore/src/storage/control-store-recovery.ts` | M2, M3, M5 |
| `apps/nanocore/src/storage/control-store-worker-client.ts` | M1, M2, M3, M4, M5, M6, M7 |
| `apps/nanocore/src/storage/control-store-worker.ts` | M1, M2, M3, M4, M5, M6, M7 |
| `apps/nanocore/src/storage/core-journal-native.ts` | M4, M5, M6 |
| `apps/nanocore/src/storage/vault-native.ts` | M3, M7 |

## Maintenance Boundary

A change that moves code across these boundaries or changes a public entry point updates `docs/core/module-map.json` in the same change. The Markdown projection is a reading aid only; the JSON file is the input consumed by the checker. This map does not authorize new compatibility layers, duplicate writers, or temporary mechanisms.
