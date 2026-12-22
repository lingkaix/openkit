# Capability Usage Ledger

This directory owns the shared capability-call and usage-record lifecycle for Workspace and Server owners.

## Boundaries

- MCP failure completion can include the observed upstream HTTP status and the exact UTF-8 size of a complete refused semantic result. The existing terminal Audit summary retains these numeric facts; Call status, usage quantity, replay and content exclusion keep their existing owners.

- `gateway-storage.ts` (registered in `../storage-operations/gateway.ts`) is the single off-Main SQLite storage owner for capability calls, usage measurements, MCP tool schema snapshots, Worker raw-output watermarks, and subscription reset audit checks. All mutations (`gateway.capability-call.{start,finish,stamp-schema,stamp-system-prompt,write-route-lineage,write-cache,recover-running}`, `gateway.usage.record`, `gateway.mcp-schema.{record,approve,import}`, `gateway.worker-raw-output.mutate`) and reads (`gateway.capability-call.list`, `gateway.usage.list`, `gateway.usage.page`, `gateway.turn-environment.read`, `gateway.launch-usage.latest`, `gateway.mcp-schema.read`, `gateway.subscription-audit.check`, `gateway.worker-raw-output.read`, `gateway.turn-observation-info.read`) execute inside the storage worker.
- `usage-ledger.ts` exposes the async public Gateway facades (`startCapabilityCall`, `recordUsage`, `finishCapabilityCall`, `finishCapabilityCallWithUsage`, `stampCapabilityCallSchemaSnapshot`, `persistLlmCapabilityCallSystemPromptDigest`, `writeGatewayRouteLineage`, `recoverRunningCapabilityCalls`, `listCapabilityCallsOffMain`, `listUsageRecordsOffMain`) delegating to `gateway-storage.ts`.
- `../composition/gateway.ts` composes `usage.read` over `gateway.usage.page` (`readUsagePageOffMain`) using `../evidence-paging.ts` continuation helpers so filtering by selectors and `mayReadThreadRecord` and pagination all run inside the storage worker, and runs startup recovery across Core and active Workspaces via `activeWorkspaceTargets`.
- Storage table definitions remain in `../storage/schema/`; route-specific authorization and dispatch remain with their feature owners.
- Record only redacted lineage and positive, source-attributed measurements; failed calls must not fabricate usage.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/capability` plus the affected Gateway tests.

See [Audit, Usage, And Evidence Records](legacy:docs/specs/20260703-audit_usage_evidence_records.md).

The optional CapabilityCall extensions document is stored in nullable `extensions_json`. The Gateway namespace has closed core values; readers ignore unknown namespaces and old null rows remain absent. `writeGatewayRouteLineage` appends or completes an attempt transactionally on the one running logical call. Equivalent usage returns the retained measurement IDs. Export/import carry both extensions and the existing gateway-entry system-prompt digest; restart recovery preserves entries and marks abandoned calls unknown.

Canonical rewrites and the existing Workspace archive path preserve other stored extension namespaces using storage-only validation. The recognized Gateway namespace still rejects unknown core values. Live protocol and audit projections continue to ignore and omit unknown namespaces; the canonical reader is not the public projection.

`CapabilityAuditLineage` supplies a trusted command request ID through `FinishCapabilityCallInput.auditLineage` and `RecordUsageInput.auditLineage`. When the stored call request is null, finish validates that command ID and writes it only to the existing AuditEvent request field; a stored call request takes precedence. Usage-recording failure forwards the same lineage to its existing finish path. The input is transient and does not change start keys, call or usage request fields, or usage equivalence. A null per-invocation request gives no request-key replay protection; the command owner must prevent duplicate or uncertain execution before invocation, as required by [Audit, Usage, And Evidence Records](legacy:docs/specs/20260703-audit_usage_evidence_records.md#capabilitycall-lifecycle).

Server Calls and measurements belong to the acknowledged Server-work owner. They have an explicit `owner: { kind: 'server' }` and a null SQL Workspace field. Server listings borrow the admitted query-only Server-work connection. Core retains the original kernel decision and its Audit. The legacy Core Call and measurement facades return typed unavailable until Gateway admission, contact, settlement, and restart inspection use the owner protocol.

Workspace admission captures the supplied actor in the existing linked Audit family before effect contact. Call insertion and this admission event share the owner's SQLite transaction. Terminal and restart-unknown Audit use that retained actor. The admission outcome remains unknown until a terminal event. Historical Calls without an actor keep that absence.

CapabilityCall uses one canonical owner union. The admitted database supplies storage authority. Usage measurements keep their existing schema.

Ordinary portable Workspace import is absent and does not insert call rows into a target database. Exported Workspace calls keep their explicit owner. A Server or foreign Workspace owner is not target access authority.

The exported call ledger can project proved `upstreamContacted: false` from a retained correlated submission PermissionDecision. Only the exact denied captured-call submission reason and correlated call identity supply that fact. Missing knowledge is omitted; absence of usage alone does not prove no contact. This projection adds no call ledger, stored field or writer and does not change live protocol shapes.

Workspace mutation facades return Promises and use the admitted database worker for the complete Call, usage, PermissionDecision and required Audit tuple. Await acknowledgement before dependent contact, publication or handle closure. Core and Server mutations use the same native FIFO and FULL acknowledgement. Server admission and terminal Audit retain their original atomic tuples. Each Core measurement retains its original separate commit; a later refusal preserves earlier acknowledged measurements and performs the original failure closeout, while a lost acknowledgement remains unknown and is never retried. The `InDb` bodies are for the supplied native savepoint or an explicitly stopped private import; they are not a live Main fallback. Main reads worker-owned rows through existing read-only, query-only WAL views and rechecks current authority after native waits.

Model measurements retain logical modelId, the actual dispatched providerModel and existing measured-profile providerRef together. Nullable historical providerModel stays unknown. Native wire, equivalent-measurement comparison, reads and portable export preserve that same fact without another ledger.

A captured MCP submission refusal joins its existing PermissionDecision, linked Audit and failed Call finish in one native transition without Usage. A later refusal has a distinct decision identity, so the original allow remains immutable. Portable ledger reads derive known no-contact from the explicit retained refusal context; an error code alone never proves contact certainty.

Both Workspace LLM/MCP admission paths require an existing non-null authority actor before native dispatch or call insertion/replay. The shared recorder checks attribution presence only; producers retain current Policy admission. Unattributed Server diagnostics and existing other-family evidence stay separate, and historical actorless rows gain no inferred actor.

`gateway-storage.ts` records the pre-adapter system-prompt digest on the existing eligible CapabilityCall row through `gateway.capability-call.stamp-system-prompt`; prompt selection and digest computation remain in `../llm/system-prompt-digest.ts`.
