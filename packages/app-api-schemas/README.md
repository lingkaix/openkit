# App API Schemas

`goal.read` accepts `inputAt` with a card ID and revision. A missing revision returns `not_found`. An existing revision returns only inputs the caller may read now.

`goal.entry.add` takes the exact delivery Item and digest for a formal review. `goal.completion.accept` takes a proposal without an accepted-card list, or the person's decision on one pending request. Core computes the list. `goal.settings.update` can name `continueCardId` to authorize another round for one stopped card without changing the Goal limit.

`@openkit/app-api-schemas` defines the App API of NanoCore: the request and response schemas and the one table of operations. NanoCore, the [Core Client](../core-client/README.md), the Web app, the administrator CLI, the remote MCP endpoint and the OpenAPI document all derive from it.

Connector operations accept a signed-in session. NanoCore checks current administrator authority.

Only the confirmed personal and Workspace reveal operations return fields for one display. Personal consent is identified by shareId on Workspace grants and their requested terms. Vault operations report lock state, references and use history without a backend identifier. A Vault use identifies a Worker or connection program that receives the value. Uses inside Core and displays to a person have no holder. Withdrawal previews and results report `shownToPerson` for a successful display. The person is never counted as a Worker or program. A Workspace withdrawal lists earlier backups. The owner or an administrator can confirm a restore with `workspace.restore-confirm`.

The provider API-key request requires `expectedSecretRef` alongside `providerId` and `apiKey`. A null value means that the caller observed no reference.

## Boundaries

- [Timeline participants](src/thread-timeline.ts) name every actor of one page. Show `displayName` and find it by kind and ID; an ID is never a name.
- [Timeline Policy badges](src/thread-timeline.ts) identify the call. A null decision ID marks a routine allow proved by the call and its admission Audit.
[Vault operations](src/vault-operations.ts) expose `vault.restore-status`, `vault.restore-confirm` and `vault.restore-declare-place` for [whole-deployment restore review](../../apps/nanocore/src/vault/README.md). The review identifies destinations and earlier places without returning credential values.

- Stable Core records, commands, events, errors and retained formats belong to [`@openkit/protocol`](../protocol/README.md). This package composes them into requests and read models and never defines a second copy.
- A schema checks shape. It grants no access and proves no state. NanoCore checks authority, current facts and secrets when an operation runs ([Architecture](../../docs/core/architecture.md)).
- [projectOperationFailure](src/operation-failure.ts) classifies a failed attempt after callers handle any typed outcome. Only its public reason may be shown. A refused check leaves an earlier unanswered request unsettled.
- The package runs in browsers. It imports `@openkit/config-schema` only through the browser-safe subpaths, never through its root. `apps/web/test/browser-package-boundary.test.ts` checks the built import graph.
- Request schemas and authority-bearing fields are strict. Schemas that read retained or observed data ignore additional descriptive fields and refuse unknown core values. The reasons are in [Contract Evolution](../../docs/core/contract-evolution.md).
- What an operation means to a user is defined in [Core](../../docs/core/README.md), not here.

## How the package is organized

- `src/operation-contract.ts`: the vocabulary of an operation definition (schemas, credentials, scope, target, stability, status code) and the rules that combine tables.
- `src/*-operations.ts`: one table for each family of operations.
- `src/operation-definitions.ts`: combines the tables into `OPERATION_DEFINITIONS`, and names the HTTP path and the MCP tool of each operation. It fails at load time when an id is duplicated or does not match its metadata in `@openkit/protocol/operations`.
- The other files in `src/` hold the payload schemas of each family. `src/memory.ts` holds the operations on a user's own Memory.
- `src/channel-management.ts` defines Channel and connection settings. These are App calls, not the methods a program uses to deliver messages. The desktop pair view reports `pausedBy` relative to the viewer. A member can clear only their own pause. An authority problem is not a member's pause. A send-only destination on open or move must be nonempty and fit the [program protocol](../protocol/README.md) place limit before a confirmation starts. Only responses that start confirmation or configure a connection can include a one-time code or key. The shared Channel result describes `expiresAt` for waiting, open and paused Channels. Connection writes take standard input in the CLI. The public settings object is empty; it cannot carry credentials. `channel.list.connectionOwners` names the owners for which the caller can add a connection. On each connection, `canManage` expresses current management rights, `ready` says whether a session can serve it now, and `input` is the last agreed input capability or null before the first agreement.
- `src/mcp-oauth-operations.ts` defines the browser's preview and decision for a desktop connection. Only a local person or a signed-in session can call them.
- `src/index.ts` is the only entry point.

One family is exported but not part of the running API: the product integrity checks in `src/integrity-operations.ts`.

`src/automation.ts` defines the full schedule and the timing view for a limited Thread. Consumers check `detailsHidden` before reading the instruction or target. Occurrence history exposes only the trigger kind in `source`.

The [Turn read](src/turn-operations.ts) can include `childActivity`. Show “This Harness does not report child activity” for `unsupported`. Only `complete` with zero counts establishes a reported zero. `unknown` means there is no report to rely on, and `partial` counts only what Core observed. When the four counts add up to more than the length of `children`, show that the list is cut.

In `workspace.backup-restore-preview`, a failed inspection returns `selected.kept.kind: "unknown"` and `selected.canonicalChoice: null`. The administrator can repeat the comparison but cannot submit it for replacement. In `selected.access`, the returning owner's ID and display name can each be unknown. Neither field falls back to the present owner. Preview and result use `presentation.savedSecrets` for a separate paragraph under **Kept**. A null value omits that paragraph. The `saved_secrets_unknown` blocker prevents replacement when Core cannot establish which secrets would be used.

When Core can identify a restore slot but cannot read its contents, `workspace.recovery-inspect` reports `Restore slot contents` in `currentState.unreadableState`. A null flag in `outcome` or `currentState.leftoverRestoreSlots` means **Not known**. Only a successful check can report absence as `false`.

In `diagnostics.app`, `gateway.modelNotice` carries the message for Models and providers. Core returns `null` when the default is usable.

`src/administration.ts` uses the [retained Policy candidate](../protocol/src/models/policy-proposal.ts) to separate the submitted `ValidatedPolicyEdit` from the prepared edit and its review digest. Only [Policy](../../apps/nanocore/src/policy/README.md) verifies that History accepted this exact proposal. A candidate schema is not authorization.

The Agent environment operations select an Agent by `agentId`. [The update schema](src/runtime-config.ts) rejects unknown fields, including a filename supplied alongside a valid Agent ID.

[`@openkit/config-schema/config-identity`](../config-schema/src/config-identity.ts) defines the read set shared by configuration, Supply and Worker operations. `config.read` returns `readSet`. Use [`selectReviewedWriteReadSet`](src/config-read-set.ts) with that set and the validation response to bind candidate dependencies only when the reviewed base still matches. `config.apply` requires `expectedReadSet`. A bundle uses `expectedReadSets` keyed by member and binds the reviewed preview with `reviewDigest`. A Worker candidate's `configuration` carries the complete set for its Agent. Retained non-Policy proposals without review evidence remain readable, but applying one requires a fresh proposal.

`config.read`, `config.list`, `config.list-revisions`, `config.validate`, and `config.apply` declare `scope: { kind: 'config-scope' }` and `target: { kind: 'configured-runtime-target' }` so NanoCore resolves exact User (`user.preferences/default`), Workspace (`workspace.settings/default`), or Server administrator authority through one shared owner, while `config.export`, `config.bundle-export`, `config.bundle-apply`, and `runtime.tls-renew` remain `scope: { kind: 'server' }`.

[Policy revision records](src/policy-revisions.ts) use `restore-authority-narrowing` only for a Server successor. Read its `restore` provenance and `auditEventId`. Both `initial` and `publication` are null. Any decision on the restore request is linked through the Audit event.

## Add or change an operation

1. Define the operation in the table of its family, with schemas that reuse `@openkit/protocol`.
2. Add its metadata to `packages/protocol/src/operations.ts`.
3. Record it in `scripts/operation-stability.json`. An operation id is never used again after it is retired; `scripts/validate-operation-stability.mjs` checks this, and [Contract Evolution](../../docs/core/contract-evolution.md) says which changes a settled operation allows.
4. Add the handler in `apps/nanocore`. The clients, the CLI, the MCP tools and the OpenAPI document follow from the definition; the generated OpenAPI file is described in [`apps/nanocore/openapi/README.md`](../../apps/nanocore/openapi/README.md).
5. Give the operation a place in the Web app in `apps/web/src/app/operation-dispositions.ts` when ordinary users can call it.

An operation whose result contains a one-time secret declares `returnsOneTimeSecret`, which keeps it out of MCP.

## Server connector and external Action grants

`administration.connector-worker-check` takes `workspaceId` and `agentId`. An administrator with Workspace read access gets the loaded Agent's `selections`, each with `entryId` and `usable`. An empty list means no selection. A failed check does not mean an empty list.

After a lost connector reply, read `audit.workspace-list`. Match `actionLinks` by original `requestId` and `operation` across pages. `eventId` identifies the page event, not another invocation. A missing link does not prove that nothing happened. Do not reissue the Action to inspect it. The links omit argument values and results. Core success does not prove completion at the destination.

`action.connector-check` compiles a declaration and endpoint without contact. An administrator can include the proposed `connection` to check audience grants and affected Workspaces. `administration.connector-list` returns the Server catalog read set and current entries to an administrator. For an HTTP OpenAPI connector, pass `expectedProposalDigest` to both stage and select. Use the checked `readSet` as `expectedReadSet` for stage. Verify that the committed stage result retains the reviewed Policy revision and pass its `readSet` as `expectedReadSet` for select. The Policy write count is for display only. A withheld set cannot authorize a write. Stage also takes `proposedEndpoint`. Select takes `confirmedVersionHeaders` from the review and the exact staged version and Connection. Use the original request ID and input to recover a lost response. A new review is necessary after a conflicting edit.

`action.describe` reports current `authority` for eligible external Actions. Only external descriptions can include `loginRequired` when the viewer can see a lapsed session. Its nullable `renewer` is a display label. Approval requirements still apply independently. Use `authority.invalidatingFacts.connectionId` for an exact outside-write exception, not the authored label. `action.read` accepts a `requestId` to distinguish a fresh request from retrieval of an approved result.

`vault.server-mcp-grant-create` accepts an optional `connectorTarget` with the Server catalog `entryId`, the staged `versionDigest`, `slot: 'secret'`, one `audience` (`people` or `workers`), the staged `authentication` header name and scheme, and the `connection` (`kind: 'http-openapi'`, `connectionId`, `endpoint`, `accountId`, `connectionValues` and `workspaceIds`). Do not send grant ids in the target, do not supply `destination` (Core derives the origin from the approved endpoint), and do not combine `connectorTarget` with `targetAgentId`, `targetLaunchId`, `targetCapabilityId`, or `actionMcpTarget`. The two audiences require separate grants. Set `connectorTarget.expectedVersion` to the `currentVersion` reviewed for this reference. Selection uses the grant IDs without another version input. The returned grant carries its derived capability id. A request without `connectorTarget` gives no connector access.

For `vault.server-mcp-secret-rotate`, send the reviewed `expectedVersion`. To keep an HTTP OpenAPI grant for an unchanged account, include its `grantId` and exact `connectorTarget` without an inner version in `confirmedAccounts`. Omission confirms none. The result includes `endedConnectorGrantIds`; null means the committed replacement is known but the ended set is not. On `vault_version_conflict`, review the current state instead of retrying with a substituted version.

`vault.grant-create` and `vault.server-mcp-grant-create` also accept an optional `actionMcpTarget` (`serverId`, `endpoint`, `slot`) mutually exclusive with Worker and connector targets. It mints an endpoint-bound `action-mcp:<sha256>` grant used only by `personActions` opened on `catalog.mcp-binding` or `administration.server-mcp-update-binding`, and never by Workers.

## Commands

- `pnpm --filter @openkit/app-api-schemas build`
- `pnpm --filter @openkit/app-api-schemas typecheck`
- `pnpm --filter @openkit/app-api-schemas lint`
- `pnpm --filter @openkit/app-api-schemas test`
- `node scripts/validate-operation-stability.mjs` checks the operation ids. Build this package first.
