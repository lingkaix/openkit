---
status: Accepted
id: knowledge_learning_and_waiting_tells_turn_state
date: "2026-12-26"
level: L2
decider: ENG-FORMAT-GRANT-020-1224 (QUALITY-LEAD stored-format YES; REVIEW-ACCESS-CONNECT-KNOWLEDGE GPT review YES at bcef2b70e4)
ruling: "Authorized under ENG-FORMAT-GRANT-020-1224 (QUALITY-LEAD stored-format YES; REVIEW-ACCESS-CONNECT-KNOWLEDGE GPT review YES): store Knowledge conversation-learning frontier and waiting tell-Source state in an optional Core-private `knowledgeMaintenance` object on `StoredTurnRowV1Schema` (`control_turns.record_json`), stripped by `decodeTurnRow` from `turn.read` and `workspace.export`, document waiting-tell Source pointer `captureChannel` and reference list semantics, and split live `KnowledgeMaintenanceOutcomeSchema` from stored `RetainedKnowledgeMaintenanceOutcomeSchema`"
discussion: "Sprint K2 Knowledge in use: conversation learning, busy tell, and attention scope"
supersedes: none
---
# Core-private Turn state for Knowledge learning and waiting tell Sources

## Question

Knowledge maintenance runs need bounded O(1) state across restarts to remember which conversation Turns they have learned oldest-first without starving older messages or letting old claims overrule newer ones, and which `tell`-channel Sources arrived while the maintenance Thread was busy or belonged to another person. Should Core add new SQLite tables, extend the public `Turn.internalExecution.knowledge` shape, or store this state as an optional Core-private member on `StoredTurnRowV1Schema` alongside `knowledgeTraces`?

## Options

- A. Add an optional Core-private `knowledgeMaintenance` object on `StoredTurnRowV1Schema` (`apps/nanocore/src/storage/retained-work-metadata-v1.ts`), stripped in `decodeTurnRow` (`apps/nanocore/src/storage/turn-record.ts`) so `turn.read`, `thread.dashboard`, and `workspace.export` never return or export it; keep stored Status Item outcomes (`RetainedKnowledgeMaintenanceOutcomeSchema`) unchanged and split live `KnowledgeMaintenanceOutcomeSchema` (`kept`, `keptReason`, `sourceId`, `waitingMessages`, optional `turnId`) from shared base fields; require `ownerScope` on `KnowledgeHumanAttentionSourceSchema`. Chosen.
- B. Place the seven fields on public `TurnSchema.internalExecution.knowledge` (`packages/protocol/src/models/turn.ts`). Rejected. `turn.read` (`apps/nanocore/src/turn-operations.ts`) and `workspace.export` (`apps/nanocore/src/runtime/history-copy.ts`) project `turn.turn` verbatim, including `internalExecution`; exposing `pendingTellSourceIds` there would disclose other people's waiting Sources, and exporting `learnedThroughAdmissionOrder` would export a database-local monotonic sequence number.
- C. Add new SQLite tables for learning cursors and tell queues. Rejected. Violates DA-3 when existing `control_turns` rows already serialize completed and failed maintenance runs atomically in the owning database and survive `VACUUM INTO` backups without changing `admission_order`.

## Criteria

Engineering Doctrine D-P5 and D-P6 (reuse existing Turn records rather than adding parallel tables), D-P15 (confidentiality: other people's waiting Sources never leak through `turn.read` or `workspace.export`), and DA-2 (additive optional fields on retained JSON records, closed core, bounded caps).

## Choice

1. `StoredTurnRowV1Schema` (`apps/nanocore/src/storage/retained-work-metadata-v1.ts`) adds an optional `knowledgeMaintenance` object with seven additive fields: `learnedThroughAdmissionOrder` (non-negative integer strictly below the Turn's own `admission_order`, comparing only within the same SQLite database), `deferredRunningTurnIds` (unique Turn IDs, max 64), `skippedTurnIds` (unique Turn IDs, max 64), `toldSourceIds` (unique Knowledge Source IDs, max 256), `skippedSourceIds` (unique Knowledge Source IDs, max 256), `settledThroughRevision` (40- or 64-hex notebook revision), and `pendingTellSourceIds` (unique Knowledge Source IDs, max 256). Reader rule: `learnedThroughAdmissionOrder`, `deferredRunningTurnIds`, `skippedTurnIds`, `skippedSourceIds`, `settledThroughRevision`, and `pendingTellSourceIds` count only when the Turn ended in state `Completed` (if a Turn crashes or fails after recording them, readers ignore them and start from the previous completed Turn); `toldSourceIds` is a fact of that run regardless of how the Turn ended so failed runs record their attempted inputs.
2. `decodeTurnRow` (`apps/nanocore/src/storage/turn-record.ts`) verifies `learnedThroughAdmissionOrder < row.admission_order` (failing closed with `recovery_required` on contradiction) and strips `knowledgeMaintenance` before producing `TurnMetadata`, keeping `turn.read`, `thread.timeline`, `thread.dashboard`, and `workspace.export` (`records/turns.jsonl`) free of Core-internal frontier and waiting-tell state.
3. `packages/protocol/src/models/knowledge-notebook.ts` separates live `KnowledgeMaintenanceOutcomeSchema` (adding `'kept'`, `keptReason: 'busy' | 'not-permitted' | 'passed-over'`, optional `turnId`, optional `sourceId`, and live-only `waitingMessages`) from stored `RetainedKnowledgeMaintenanceOutcomeSchema` (keeping `turnId` required, the five stored outcomes, and no `'kept'`/`keptReason`/`waitingMessages`/`sourceId`) via shared base fields, leaving `apps/nanocore/src/storage/retained-work-items-v1.ts` unchanged.
4. `packages/app-api-schemas/src/action-center.ts` requires `ownerScope: KnowledgeOwnerScopeSchema` on `KnowledgeHumanAttentionSourceSchema` so Workspace, User Memory, and Server Knowledge Proposals are always unambiguously identified while `workspaceId` names the queried Workspace (the caller's personal Workspace for User Memory and Server Proposals).
5. Source pointers (`sources/<sourceId>.md`) kept while a notebook is busy mark themselves as waiting tells via `x-openkit-source.captureChannel` set to `'knowledge.tell'`, `'memory.tell'`, or `'knowledge.server.tell'` (`'knowledge.source.register'` remains an ordinary Source that is never waiting; in Workspace scope, a waiting tell also carries a local `x-openkit-source.originatingThreadId`, so imported Workspace pointers with `originatingThreadId: null` stay ordinary material and never wait), and persist the caller-supplied reference list as a JSON array in the pointer's Markdown body (`apps/nanocore/src/knowledge/pending-tells.ts` selects waiting tells by `captureChannel`, resolves the teller and presented credential from the matching `knowledge.source.register` Audit event, and reads the body JSON array back in `readFollowUp`; an edited body that is no longer a JSON list loses only the references without affecting the verified raw Source text).

## Premises

1. `control_turns.admission_order` is a database-local strictly increasing unique integer enforced by `control_turns_assign_admission_order` and `control_turns_keep_admission_order` triggers and preserved verbatim by `VACUUM INTO` backups; `workspace.export` writes `records/turns.jsonl` from `turn.turn`, which omits `knowledgeMaintenance`, and no import path renumbers `admission_order` while keeping `knowledgeMaintenance`.
2. When `deferredRunningTurnIds` reaches 64, the learning frontier stops advancing before the next running Turn rather than dropping one; when `pendingTellSourceIds` reaches 256, a new `tell` is refused plainly before storing any Source rather than dropping an entry.
3. If `settledThroughRevision` is absent from the notebook after restore, conversion, or history damage, a maintenance run scans all present tell-channel Sources once without failing or marking them done.

## Effects

- `apps/nanocore/src/storage/retained-work-metadata-v1.ts`, `apps/nanocore/src/storage/turn-record.ts`, `apps/nanocore/src/runtime/history-turns.ts`, `apps/nanocore/src/runtime/history-write-operations.ts`, `apps/nanocore/src/runtime/history-operations.ts`, `apps/nanocore/src/runtime/work-history.ts`, `apps/nanocore/src/runtime/work-history-writes.ts`: Core-private `knowledgeMaintenance` schema, validation, stripping, and storage-worker read/write support.
- `packages/protocol/src/models/knowledge-notebook.ts`: split live `KnowledgeMaintenanceOutcomeSchema` and stored `RetainedKnowledgeMaintenanceOutcomeSchema`.
- `packages/app-api-schemas/src/action-center.ts`, `packages/app-api-schemas/src/attention-operations.ts`: required `ownerScope` on `KnowledgeHumanAttentionSourceSchema` and updated `attention.list` description.
- `docs/core/retained-format-register.json`: updated `Thread and Turn records` `readerBoundary` plus the Workspace Knowledge, User Memory, and Server Knowledge `readerBoundary` rows for waiting-tell `captureChannel` values and pointer-body JSON reference lists.
- `apps/nanocore/src/knowledge/pending-tells.ts`, `apps/nanocore/src/knowledge/workspace-knowledge-service.ts`, `apps/nanocore/src/knowledge/user-memory-service.ts`, `apps/nanocore/src/knowledge/server-knowledge-service.ts`, `apps/nanocore/src/storage/waiting-tell-pointer-format.contract.test.ts`: waiting-tell `captureChannel` values (`knowledge.tell`, `memory.tell`, `knowledge.server.tell`), pointer-body JSON reference list readback, teller lookup via `knowledge.source.register` Audit events, and literal stored-text format proof.

## Reasoning

Storing the frontier and waiting-tell state on `StoredTurnRowV1Schema` follows the established `knowledgeTraces` and `fileInputsTurn` boundary: durable across restarts and SQLite backups with zero SQLite migrations, strictly validated on read and write, and guaranteed never to leak other people's waiting Sources or database-local ordering integers through `turn.read` or `workspace.export`.
