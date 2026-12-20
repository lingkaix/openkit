---
status: Accepted
---
# Module Map

This document describes the 20 owner modules of the NanoCore, NanoHost and shared-package production code. The machine-readable map is `docs/core/module-map.json`, and `scripts/check-module-deps.mjs` is its executable check. The map assigns each production path to one accountable owner and names each owner's public port. It does not move code, change behavior or own any persisted shape.

## Perimeter

The perimeter is every file below `apps/nanocore/src`, `apps/nanohost` and `packages`, except tests, test support, fixtures, Markdown documents, conformance and script inputs, and build configuration. The JSON field `perimeter.exclude` holds the exact exclusion patterns. The checker skips `.git` and the build output directories `node_modules`, `dist`, `target`, `coverage` and `.turbo`; a file in another hidden directory needs an owner. Code and assets both need an owner.

## Owners and Ports

| Owner | One responsibility | Public port (ID, path, named exports) |
| --- | --- | --- |
| Contracts | Runtime-neutral definitions of each owner's public messages, validation and canonical identity rules. | P01 `packages/protocol/src/contracts-port.ts` (`contractsPort`); P174 `apps/nanocore/src/runtime/worker-image-settlements-codecs.ts` (`WorkerImageSettlement`, `WorkerImageSettlementConflict`, `WorkerImageSettlementDeferred`, `WorkerImageSettlementIdentity`, `WorkerImageSettlementIdentitySchema`, `WorkerImageSettlementSchema`) |
| Files | Publish and serve authorized content and immutable bytes in its storage scope. | P02 `packages/storage/src/files-port.ts` (`FilesPort`) |
| Database | Execute an owner's bounded read or transaction on its one admitted SQLite file. | P03 `apps/nanocore/src/storage/control-store-worker-client.ts` (`DatabasePort`); P62 `apps/nanocore/src/storage/vault-homes.ts` (`CoreDb`, `VaultOwner`, `VaultOrigin`, `vaultOrigin`, `vaultRow`, `vaultRows`, `orderVaultRows`, `prepareVaultHomes`, with Entry `apps/nanocore/src/index.ts` narrowed to `apps/nanocore/src/storage/vault-homes.ts`); P63 `apps/nanocore/src/storage/vault-home-transaction.ts` (`writeVaultHome`); P64 `apps/nanocore/src/storage/control-product-writer.ts` (`assertControlProductWriter`, `ControlProductPreconditionError`); P65 `apps/nanocore/src/storage/db.ts` (`openWorkspaceGenerationSqliteForWorker`, `openAdmittedWorkspaceReadDb`, `finishCoreBoot`); P70 `apps/nanocore/src/storage/command-request-records.ts` (`CommandRequestRecord`, `readRawCommandRequestRowByKey`, `hasActiveCommandRequestRow`, `hasStorageReceiptByKey`, `readStorageReceiptByKey`, `readWorkspaceDeleteStorageReceipts`, `buildPendingRestoreInventoryWorkspacesStatement`, `notExistsIdempotencyReceiptSql`, `readRawIdempotencyReceiptRow`, `iterateUnexpiredCommandReceipts`, `readNavigationPendingReceiptSizes`, `hasTurnIdempotencyReceiptEffect`, `readTaskStartTurnReceipts`, `readAdmitTurnStorageReceiptRequestIds`, `readReceiptResponsesByRequestId`, `readArtifactReviewDecisionReceipts`, `readWorkerEnvironmentActivateReceiptArtifactIds`, `readAppliedNanoHostPhysicalEpochFence`, `commandRequestKey`, `commandRequestExpiresAt`); P74 `apps/nanocore/src/storage/command-request-codecs.ts` (`CONNECTOR_COMMANDS`, `CommandRequestName`, `CommandRequestRecord`, `CommandRequestResponse`, `CommandRequestResponseKind`, `CommandRequestScope`, `ConversationCommandReceiptMetadata`, `SchedulerCredentialRefSchema`, `commandRequestOwner`, `VaultEpochPlacementSchema`, `VaultEpochPlacement`, `NanoHostEpochInvalidationSchema`); P77 `apps/nanocore/src/storage/control-store-config.ts` (`CONTROL_STORE_BUDGET`, `CONTROL_WORKER_LIMITS`, `ControlStoreNoSpaceError`, `configureOwnedSqlite`, `controlStoreDriverFailure`); P172 `apps/nanocore/src/lib/store-errors.ts` (`StoreRecordNotFoundError`) |
| Identity | Establish the current principal and its identity relationships. | P04 `apps/nanocore/src/auth/identity-port.ts` (`IdentityPort`, `Actor`, `auditAuthenticationFromActor`, `lookupCanonicalUser`); P68 `apps/nanocore/src/auth/access-token-store.ts` (`revokeOpenKitAccessTokenRecord`, `accessTokenActor`); P182 `apps/nanocore/src/auth/administrator-delegation.ts` (`readBootstrapAuthority`) |
| Policy | Decide whether this subject may perform this operation now. | P05 `apps/nanocore/src/auth/policy-port.ts` (`PolicyPort`); P57 `apps/nanocore/src/auth/operation-authorizer.ts` (`permitsEntry`, `permitsNativeEntry`, `currentAccessTokenActor`, `permitsRemoteMcp`, `credentialLimits`, `isWorkspaceOperationAuthorized`, `canPublishScheduledEvent`, `currentSchedulerAdmissionWorkspaceAuthority`, `admittedServerKnowledgeActor`, `withSchedulerLaunchAuthority`, `requireAdministratorOperation`); P175 `apps/nanocore/src/policy/admitted-document.ts` (`readAdmittedPolicyDocument`, with narrowed Policy -> Execution reads to `runtime/execution-journal.ts` P123 and `storage/core-journal-codecs.ts` P85); P177 `apps/nanocore/src/auth/goal-domain-support.ts` (`goalDomainSupportError`) |
| History | Commit and read the ordered record of work and its human decisions. | P06 `apps/nanocore/src/runtime/pending-request-flow.ts` (`HistoryPort`); P75 `apps/nanocore/src/storage/control-store-server-work-authority.ts` (`resolveCurrentServerWorkActor`) |
| Hosts | Establish which compute node and epoch can participate and what it can guarantee. | P07 `apps/nanocore/src/storage/nanohost-transport-owner.ts` (`transitionAdmittedNanoHostRuntimeTarget`); P81 `apps/nanocore/src/runtime/nanohost-runtime-target-records.ts` (`NanoHostRuntimeTargetRecord`, `getNanoHostRuntimeTarget`, `requireStoredNanoHostPhysicalEpoch`, `requireNanoHostPhysicalEpoch`); P178 `apps/nanocore/src/runtime/nanohost-runtime-target-status.ts` (`NanoHostRuntimeTargetStatusObservation`, `readConfiguredNanoHostRuntimeTargetStatusAsync`, with narrowed Hosts -> Entry `config/mode.ts` and Hosts -> Execution `storage/core-write-reads.ts` access) |
| Execution | Admit a Turn to its exact executor and settle the attempt from matching evidence. | P08 `apps/nanocore/src/runtime/execution-backend.ts` (`ExecutionBackendPort`); P76 `apps/nanocore/src/runtime/nanohost-image-journal.ts` (`buildTurnImageObjectInput`); P85 `apps/nanocore/src/storage/core-journal-codecs.ts` (`SECURITY_CONTAINMENT_LIMITS` and Core journal codecs); P180 `apps/nanocore/src/storage/nanohost-retirement-native.ts` (`admitRetirementInspectionInDb`, `applyOriginalNanoHostRetirement`, `readOriginalWorkerRetirementCover`, `readRetirementInspectionScope`, `receiveRetirementInspectionInDb`, with narrowed Database `storage/control-store-worker.ts` caller access) |
| Workspace | Control which Workspace generation accepts work and when it can be replaced or removed. | P09 `apps/nanocore/src/storage/workspace-port.ts` (`WorkspacePort`); P51 `apps/nanocore/src/storage/workspace-owner-records.ts` (`assertPublishedPersonalWorkspaceOwner`, `beginWorkspaceInitialization`, `quickChatWorkspaceIdForUser`, with narrowed History `apps/nanocore/src/runtime/goal-owner.ts` and Execution `apps/nanocore/src/storage/control-store-admission.ts` access); P179 `apps/nanocore/src/storage/workspace-lifecycle-receipts.ts` (`accessDenied`, `recordLifecycleAudit`, `requireDisabledUser`, `requireNoLifecycleAudit`, with narrowed Workspace -> Entry `audit-events.ts`/`operation-error.ts`, Identity `auth/user-disable-native.ts`, and Execution `storage/control-store-admission.ts` access); P183 `apps/nanocore/src/lib/native-product-reads.ts` (`NativeProductReads`, `NativeWorkspaceMetadata`, `createNativeProductReads`, with narrowed Knowledge, Supply, and History caller access, and narrowed Workspace -> History `control-store-product-records.ts` and Workspace -> Entry `bootstrap/readiness.ts` access) |
| Vault | Keep secret material in protected custody and authorize its exact use. | P10 `apps/nanocore/src/vault/vault-port.ts` (`VaultPort`); P66 `apps/nanocore/src/storage/vault-portable.ts` (`makeVaultHistoryInert`); P67 `apps/nanocore/src/storage/vault-supply.ts` (`livePlanOrigin`); P69 `apps/nanocore/src/storage/vault-derived-native.ts` (`sealWorkspaceVault`) and P171 `apps/nanocore/src/vault/vault-grant-requests.ts` (`isVaultGrantRequest`, `canReviewVaultGrant`) |
| Gateway | Execute an admitted capability at the external boundary and account for its outcome. | P11 `apps/nanocore/src/runtime/worker-mcp-gateway.ts` (`GatewayPort`), P168 `apps/nanocore/src/catalog/action-registry.ts` (Action compilation, lookup and verification) and P170 `apps/nanocore/src/administration/server-mcp-operations.ts` (`actionDiscovery`, including `operationView`) |
| Channels | Bind external conversations to authorized work and deliver authorized notifications. | P12 `apps/nanocore/src/channels/discord-owner.ts` (`ChannelsPort`); P173 `apps/nanocore/src/storage/communication-writer-codecs.ts` (`CommunicationWriterCommandSchema`, `CommunicationWriterReplySchema`) |
| Supply | Resolve a requested agent and its authorized inputs to a reproducible setup. | P13 `apps/nanocore/src/agents/setup-resolver.ts` (`supplyPort`) and P169 `apps/nanocore/src/catalog/resource-catalog.ts` (scoped connector catalog) |
| Knowledge | Make accepted knowledge retrievable with its provenance and audience. | P14 `apps/nanocore/src/knowledge/index.ts` (`KnowledgePort`) |
| Light Apps | Give agents and generated interfaces the same governed access to an app's declared data. | P15 `apps/nanocore/src/generative-kernel/commands.ts` (`lightAppsPort`, `LightAppAction`) |
| Environment provider | Keep a specified Sandbox incarnation present or absent on NanoHost. | P16 `apps/nanohost/src/epoch_runtime/environment_provider.rs` (`EnvironmentProvider`) |
| NanoHost node link | Carry the NanoHost session, assignments and scoped observations to Core. | P17 `apps/nanohost/src/session/nanocore_session.rs` (`connect_verified_session_transport`) |
| Harness adapter | Drive one selected native agent runtime under its declared intake and stop capabilities. | P18 `packages/worker-shim/src/adapter-registry.ts` (`WorkerResidentAdapter`, `WORKER_ADAPTERS`); P166 `packages/worker-shim/src/lifecycle-deadline.ts` (`WorkerClock`, `SYSTEM_WORKER_CLOCK`, `LIFECYCLE_DEFAULTS`, `createLifecycleDeadline`, `LifecycleDeadline`); P167 `packages/worker-shim/src/native-open-control.ts` (`NativeOpenControl`, `createNativeOpenControl`, `raceNativeOpenWait`, `throwIfNativeOpenInterrupted`) |
| Worker Shim | Keep the desired Worker inventory and its input and outcomes on one guest. | P19 `packages/worker-shim/src/worker-shim-port.ts` (`WorkerShimPort`) |
| Entry | Expose the same governed operations to Web, CLI, channels and the single MCP endpoint. | P20 `apps/nanocore/src/operation-invocation.ts` (`EntryPort`); P53 `apps/nanocore/src/audit-events.ts` (`recordWorkspaceAuditEvent`, `recordServerAuditEvent`, `auditEventFromRow`); P98 `apps/nanocore/src/bootstrap/readiness.ts` (`assertScopeAdmitted`, `isScopeAdmitted`, `refuseScope`, `scopeAdmissionFailures`, `ScopeAdmissionFailure`); P107 `apps/nanocore/src/config/mode.ts` (`BootConfigError`, `CoreMode`); P176 `apps/nanocore/src/config/workspace-config-lookup.ts` (`findWorkspaceConfig`, with narrowed Knowledge, History, Execution, and Supply caller access) |

A port is a named export, not a file. A cross-owner import is public only when it names a port export, or when it enters a package through an entry in that package's `package.json` `exports`. Every other cross-owner import is private, including namespace, default, side-effect and dynamic imports of a non-entry file. P16 and P17 are Rust items; the TypeScript import rules do not apply to them.

## Path Selectors

Each owner lists `pathGlobs`. An exact path beats a glob. Among matching globs, the glob with the longest fixed prefix wins. A path with no owner, or with two owners at the same precedence, is an error. An exact selector whose path does not exist, or a glob selector that matches no perimeter path, is an error. A directory glob covers a directory whose files all have one owner; a new file there gets that owner. A new file in a mixed directory has no owner until a change adds its exact path.

## Allowed Dependency Directions

The JSON field `allowedDependencies` uses `from` for the importing owner and `to` for the imported owner. An owner may always use itself and Contracts. Contracts imports no other owner.

- Files may import Policy, Database.
- Database may import no other owner.
- Identity may import Database.
- Policy may import Identity, Database.
- History may import Policy, Files, Database.
- Hosts may import Identity, Database.
- Execution may import Hosts, History, Policy, Database.
- Workspace may import Policy, Execution, Database, Files.
- Vault may import Policy, Database.
- Gateway may import Policy, History, Vault, Database.
- Channels may import Policy, Gateway, Database.
- Supply may import Policy, Gateway, Files, Database.
- Knowledge may import Policy, Files, Database.
- Light Apps may import Policy, Files, Database.
- Environment provider may import no other owner.
- NanoHost node link may import Environment provider.
- Harness adapter may import no other owner.
- Worker Shim may import Harness adapter.
- Entry may import History, Identity, Policy, Workspace, Supply, Knowledge, Light Apps, Execution, Hosts, Gateway, Vault, Channels.

An allowed entry can narrow its edge. `targets` limits the target paths, `importers` limits the importing paths, and `symbols` limits the imported names and comes with `importers` and one exact `specifier`. The specifier resolves through a package export to the target, and the target exports each name. In the importer, a restricted name is only the callee of a direct call; any other use (a re-export, a namespace import, an export, an assignment, an argument, an object property) makes it available to other code and does not pass. The guest credential helper `packages/worker-shim/src/credential-helper-agent.ts` may only call `createPrivateTree` and `removePrivateTree` from `@openkit/storage/private-tree`; a target named under `symbols` imports no perimeter file. Type-only imports follow the same directions as value imports.

## Check Semantics

The checker parses each TypeScript or JavaScript perimeter file with the TypeScript parser. It reads import and re-export declarations, `import(...)`, `require(...)` and `import("...")` type references. It resolves relative specifiers and `@openkit/*` package specifiers through each package's `exports`; a subpath that no entry exports resolves to the file itself and is private. For a Rust perimeter file it reads direct `crate::name` paths and `mod name;` declarations outside test items and checks their direction only.

These conditions are hard errors: an unowned or doubly owned path, a port whose path is outside its owner or whose named export does not exist, a narrowing path outside its owner, a restricted target that imports a perimeter file or does not export a restricted name, a restricted specifier that does not resolve to its target, a restricted name that its importer uses other than as a direct callee, and an import from a package into an app.

These conditions are identity keys:

- `privateImports`: importer, target and imported symbol (`*` for a namespace, side-effect or dynamic import), counted per import.
- `wrongDirection`: importer and target, for a TypeScript or JavaScript cross-owner edge whose owner pair is not allowed.
- `rustDirection`: importer and target, for a Rust cross-owner pair whose owner pair is not allowed.
- `cycleEdges`: importer and target, for a value import inside a strongly connected component of the value-import graph.

`scripts/module-boundary-baseline.json` holds the existing keys as allowances. A new key or a higher count fails. A missing key or a lower count also fails until the baseline shrinks; `--write-baseline` only removes keys or lowers counts. `--seed` writes a baseline only when none exists. The checker prints the four totals as diagnostics.

## Operations

The JSON field `operations` names the operation registry of the Database writer (`transactionHandlers` in `apps/nanocore/src/storage/control-store-worker.ts`), the function whose transaction acknowledges a dispatched request (`flush`), the writer call whose callback holds that transaction (`write`), the route functions that acknowledge a request before the dispatch (`maintainDatabase`), the file families that the writer opens, and one entry per registry key. An entry gives the one deciding owner and the file families that the operation may run on. An entry named `<key>/<subkind>` covers one request subkind whose deciding owner differs from the key's owner, whose families extend the key's families, or whose request a route acknowledges (`acknowledgement`); the request codecs and guards stay the home of finer per-stage placement. These conditions are hard errors: a registry key without an entry, an entry without a key, an unknown owner or family, a subkind whose literal appears in no perimeter source, an acknowledgement that is not a declared route, an exported registry, a second reference to the registry besides its single dispatch, a dispatch function that is exported, called other than once inside the acknowledging function, or called outside the callback of the writer call. The checker also reads two facts from the code. A call of a route inside the `then` branches of enclosing `if` statements whose conditions together test `<x>.operation === '<key>'` (and optionally `<y>.kind === '<subkind>'`) routes that key or subkind; each `||` operand is one path, and the paths of nested conditions combine; its entry must declare that route, and an entry that declares a route must be routed there. A throwing `if` at the top of a handler, or at the top of a branch that tests a subkind, that compares the selected file's scope (`<x>.scopeDb.scope`) limits the families of that key or subkind; its entry (or the key entry when the subkind has none) must not declare a family that the guard refuses.

## Bridge Files

The JSON field `bridgeFiles` lists files whose code still serves more than one owner. Each has one custodian owner in its selector; the list feeds the multi-module bridge rule of `scripts/check-structure.mjs`, which rejects new units in these files. A Phase R fill that splits such a file removes it from the list. A listed path that no longer exists is an error.

## Maintenance Boundary

A change that adds a production file in a mixed directory, moves code between owners or changes a port updates `docs/core/module-map.json` in the same change. A deletion that removes a violation shrinks the baseline in the same change; it cannot buy an exception elsewhere. Growing the baseline is a loosening and needs an independent review.
