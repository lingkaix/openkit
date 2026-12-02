# @openkit/core-client

Use `client.operations['nanohost.runtime-target']({})` for the configured NanoHost status with the existing read credentials. A ready response carries a lowercase `hepoch_` UUIDv7; an unready response carries null. BREAKING-020 changes this operation in place; legacy hex epochs are rejected.

SSE preserves bounded `item-preview` events and their exact body selector. Receiving a preview does not fetch its body. Call `client.operations['thread.item-body']` only for an explicit full-body read; source admission is repeated by NanoCore.


Ordinary SSE validates and preserves the server-authored Turn error presentation, including its closed class and exact owner inspection action. The client classifies no error and creates no error-retry action.

JSON operations share one capture retry in the transport. Only a typed authorized pre-effect `workspace_frozen` response with `Retry-After: 1` and NanoCore's authentication-context binding permits replay, for at most 20 seconds. Every attempt retains the original serialized input, revision and request identity. Network errors, unknown outcomes, other refusals and raw request streams stop without replay. Call `client.operations[id](input, { signal })` to cancel a pending operation, or pass a lifetime `signal` when constructing the client. Sign-in, sign-up and sign-out cancel pending requests on that client; NanoCore checks the retained context before a replay can affect a different session. UI callers use this policy directly rather than adding decision loops.

Thread dashboard reads validate the authenticated viewer id and bounded participant display names alongside existing work state; no separate user-directory request is needed for conversation attribution.

Dashboard work status contains selected Agent, active Turn status, pending attention counts and latest Artifact; active-work rows contain no mode field. Conversation, Task and Goal operation results and their exact lineage prove the selected workflow.

The bounded dashboard declares current-run and referenced-window coverage. `taskInputs` objective summaries are NanoCore-verified projections; the client does not infer them from message JSON. Complete runtime activity remains unavailable in this projection, and its source owner retains full verification.

Governance reads forward optional `turnId`, `capabilityCallId` and `itemId` selectors to the same shared read operations. Pass the returned cursor to continue the original filtered list; the client does not count or filter a loaded page as if it were a complete server result, and the read mints no mutation identity.

`client.operations` exposes the Goal definitions with strict input and output codecs and automatic missing request-id insertion. `goal.read` returns current intent and cards, exact proposed and active Plan versions, shared request state and claim, linked ordinary Tasks and disposition. Human decision operations resolve exact Pending Requests; grant consumption belongs to the Goal owner and does not launch work. Retired Goal SDK methods and routes have no aliases.

`@openkit/core-client` is the composed typed HTTP and SSE client used by the SPA and protocol integration tests.

The package owns transport, request-id insertion, response validation, capability helpers, and turn-event iteration.

`client.operations['approval.respond']`, `client.operations['question.answer']`, and `client.operations['pending-request.withdraw']` submit request-identified pending-request commands. The commands use the definition-derived JSON routes; clients do not resubmit the raising Turn to obtain an outcome.

It does not own NanoCore App API schemas.

Core protocol payloads come from `@openkit/protocol`.

NanoCore App API payloads come from `@openkit/app-api-schemas`.

## Implementation Entry Points

[`src/transport.ts`](src/transport.ts) owns HTTP request construction, configured headers, cookie credentials, and response validation through [`src/http.ts`](src/http.ts). JSON POST and PATCH operations share that wire policy; stream and empty-response operations retain their distinct semantics. [`src/transport.test.ts`](src/transport.test.ts) checks the wire boundary and failure propagation without a live server.

[`src/request-id.ts`](src/request-id.ts) owns missing request identity insertion. Sub-clients use `withRequestId` for body-carried command identities; explicit header-carried identities remain at the routes that own that contract.

[`src/events.ts`](src/events.ts) shares event URL construction between Fetch and EventSource while each transport retains its own streaming, cursor, and reconnect lifecycle. On validation or replacement-construction failure, the transport stops immediately; the iterator drains its already validated prefix, rejects once, then returns done.

[`src/operations.ts`](src/operations.ts) derives `client.operations[id](input)` from the composed shared operation tables, including request-id insertion, canonical JSON POST placement and output validation. Migrated Workspace, Thread, Turn and Goal operations have no `client.core` or `client.app` method or old route alias. `workspace.list({})` returns authorized summaries; select `entry.workspace` when a consumer needs a Workspace record. Thread creation accepts one object containing `workspaceId`, `name`, optional `visibility`, and optional `requestId`. Turn events retain their SSE transport. The mapped client type preserves each operation's input and result rather than a family-wide union. Run `pnpm --filter @openkit/core-client exec vitest run src/operations.test.ts` for this transport boundary; package typecheck also compiles the negative join probes.

## Client Shape

Workspace snapshot capture and verification use the composed JSON operations. `client.operations['workspace.backup-download']({ workspaceId, backupId })` sends the shared logical selector by JSON POST and returns the original `application/octet-stream` body without buffering it. It uses the same configured headers, credentials and typed API failures as other client operations. Other streaming families retain their existing bindings.

- `client.operations`: definition-derived product operations, including `conversation.submit`, `turn.feedback`, Vault administration and reference operations, capability usage, audit, search, redacted Agent Environment Package snapshot readback, Material reads and mutations, bootstrap-token consumption, OpenKit access-token administration including cross-user ownership, and personal administrator-token inventory and default selection.
- `client.core`: metadata discovery and the Thread event stream.
- `client.app`: raw portable archive download for `workspace.archive-download`. Ordinary archive import and dry-run streams are absent.
- `client.operations` exposes the current-administrator Worker environment operations and the private administration conversation entry. Every input carries its complete logical selectors; destructive purge binds confirmation to the same storage reference and revision.
- `client.operations[id]`: the `runtime.*` configuration editor and reload operations.
- `client.operations[id]`: the `provider-subscription.*` operations for fixed provider inventory plus provider-scoped account, device-code login, logout, quota, and auto-top-up routes. Quota and auto-top-up omit missing percentages and monetary fields rather than inferring zero; a successful quota with no percentage is Provider did not report usage.
- `client.auth.email`: Better Auth email sign-up, sign-in, sign-out, and `getSession` reads. The session read validates the active user or returns null when no session exists; it supplies identity when administrator Workspace discovery contains multiple owners.
- `client.capabilities`: `refresh`, `snapshot`, `supports`, and `require` helpers over `/api/meta`.
- `client.operations`: Canonical Agent inventory, detail and health refresh operations.
- `client.operations['attention.list']`: definition-derived unified Human Attention read model with one selector object.

`parseWorkspaceSharingError(error)` narrows a generic `ApiCallError` only when it validates as the closed Workspace sharing error family.

Deprecated flat aliases are not exported.

`client.operations['app-update.prepare']`, `client.operations['app-update.start']` and `client.operations['app-update.status']` project the deployment-admin App-update contract. Keep the host-assigned request ID before starting; an uncertain response requires status for that ID, not a new update. Sources are published-release identities (`tag`, `sourceCommit`, `appDigest`). Observed status and prepare reviews discard additive fields such as an old `kind` through the shared readers; commit-only observations are invalid. The client does not perform host effects or infer completion from a successful HTTP submission.

The App-update response fixtures in `src/client.test.ts` include the complete approval summary and installed/preparation helper checksums. Prepare, start and status route tests compare the complete parsed responses.

`client.operations['catalog.mcp-binding']` sends optional Vault credential bindings through the existing Workspace binding operation. A supplied array replaces those bindings, including an empty array to clear them; omission preserves current credentials for policy-only updates. Input and response types remain derived from the shared App API schemas.

## Commands

- `pnpm --filter @openkit/core-client test`
- `pnpm --filter @openkit/core-client typecheck`
- `pnpm --filter @openkit/core-client lint`
- `pnpm --filter @openkit/core-client build`

`client.operations['administration.configuration-apply']` submits a human-confirmed immutable catalog candidate; its response distinguishes persisted configuration from successful reload and restart requirements.

`client.operations['vault.secret-create']`, `client.operations['vault.secret-rotate']`, `client.operations['vault.secret-revoke']`, `client.operations['vault.grant-create']`, and `client.operations['vault.grant-revoke']` project deployment-admin workspace secret management. Secret material appears only in POST request bodies; result schemas contain metadata only.

`client.operations['conversation.navigation']` validates the selected-Workspace conversation activity projection, including optional `limit` and opaque `cursor` inputs and `nextCursor` continuation; NanoCore owns ordering, current activity classification, and viewer-relative attention.

`client.operations['worker.list']` reads the selected-Workspace current Worker projection, including exact recorded work and separately labeled package preference and last-used model. NanoCore owns Thread visibility and the additional audit permission for usage; the client validates the response without joining records or exposing hidden runtime identity.

## Native Environment Administration

`client.operations['runtime.agent-environment-read']({ fileId })` reads the private administration projection; `client.operations['runtime.agent-environment-update']` sends literal overrides/removals with the existing file revision and exact image/default identities. Both validate the shared App API contract. Persisted, reloaded and acknowledged native state remain separate; an edit applies to later Turns through a successor.

The private native environment configuration client discards inert additive response metadata, including nested status and environment identities, through the shared App API readers before returning the owned core.

`operations['runtime.file-delete']` sends the strict Provider deletion command through the definition-derived JSON POST transport. It requires an exact Provider file ID and existing revision and maps the empty HTTP 204 response to logical `null`. NanoCore owns revocation and restart-required activation.

`client.operations['usage.read']` preserves the Workspace-authorized redacted `routeLineage` projection from the shared App schema. The administrator CLI `usage.read` operation returns that same client reader result; remote MCP separately projects the native Usage owner. Neither projection rebuilds private Provider lineage.

Knowledge reads, Sources, retrieval, preparation, proposals and the Notebook page lifecycle use `client.operations` derived from the two Knowledge definition tables. The `client.app` and `client.core` handwritten Knowledge methods are removed. Caller argument types preserve schema defaults, and command request identities travel in `x-openkit-request-id`; trace-only retrieval and preparation require no command identity. Page creation, update and deletion return the shared Notebook publication result; list returns exact full OKF pages.

JSON-bound Artifact operations use `client.operations` with one selector-and-payload object. `client.artifactFiles.import(metadata, body)` streams a raw original with bounded query metadata and the retained request identity in its header. `client.artifactFiles.download(selector)` returns the exact immutable body stream, byte length, media type and SHA-256; `browserDownloadUrl(selector)` supports authenticated browser navigation. Neither binary operation exists on `client.operations`. Artifact list/read response types derive from the same definitions; retired hand-written Core and App Artifact methods remain deleted.

`client.artifactFiles.commitVersion(metadata, body)` streams the exact next original using the expected current Artifact version and an idle target Thread. Its retained request identity permits exact replay without consuming retry bytes. `artifact.version-list` and `artifact.version-read` expose retained version lineage and exact historical state through `client.operations`; both inline and streamed commits return the same `{ artifact, version }` contract. An uncertain response must keep the original request identity and input. Historical downloads always retain their exact version selector.

Conversation discovery/submission, Task start, human attention and Pending Request decisions use `client.operations` with one selector object. The former App/Core/Action Center methods and Action Center sub-client are removed.

NanoHost administration, deployment backup and layout inspection use `client.operations[id]` with logical selector objects. Enrollment, issue and rotation return only redacted metadata while NanoCore writes the configured exclusive credential sink. `backup.create({})`, `backup.verify({ backupId })` and `storage.layout-report({})` retain server-managed local handles and deployment-administrator admission.

Automation, Scheduler and Recovery use the definition-derived `client.operations` methods from the automation, scheduler, and recovery tables, with complete selector objects. Recovery retry carries Workspace, Thread, Turn and request identities. A declared empty success requires HTTP 204 with zero response bytes and maps to the output schema’s logical `null`; a different successful status or exposed bytes raise `ProtocolValidationError`; API failures still use `ApiCallError`, and other JSON responses retain schema validation. The old App methods are removed.

Scheduler response fixtures mirror the current FIFO admission projection without retired priority, aging or pool-constraint fields. Automation fixtures use a typed paused definition with an existing Thread, complete interval cadence and immutable responsible actor; resume supplies the expected revision and exact UTC instant.

Server-managed JSON transfer uses `client.operations['workspace.export']({ workspaceId })`. The shared operation client preserves an explicit request id and generates one when omitted. The archive method that remains is the download method under `client.app`.

All Kernel and Generative UI calls use `client.operations[id](input)` with complete logical selectors. The former App methods from the Kernel and Generative UI definition tables are removed; Generative UI resource results remain JSON and mutation request identities use the derived header binding.

Workspace synchronization uses `client.operations['sync.review-decide']({ workspaceId, reviewId, ...input })`, `client.operations['sync.recovery-decide']({ workspaceId, reconciliationRecordId, ...input })`, and the corresponding derived reads from the synchronization definition table. The former synchronization methods in `client.app` are removed.

Workspace sharing, invitation decisions, leave, ownership transfer, access recovery, user disable, Workspace deletion and deleted-resource recovery use the sixteen canonical lifecycle definitions through `client.operations[id](input)`. Inputs retain logical `workspaceId`, `invitationId` and `targetUserId` selectors, with command identity in `x-openkit-request-id`; invitation creation returns HTTP 201 and deletion retains HTTP 200/202. Their former App methods and input aliases are removed, while `parseWorkspaceSharingError` still validates safe typed owner failures.

Ordinary Workspace, Thread and Turn commands, Workspace dashboard and Turn feedback use `client.operations[id](input)` with complete logical selectors. Request identity stays in `x-openkit-request-id`; `client.core` retains metadata and the Thread event stream. The former named Core and App methods are removed without aliases.

All twenty-seven Agent, Worker and resource catalog operations use `client.operations[id](input)` with complete logical selectors. Request identities retain caller values or use the existing generator when omitted; catalog request bodies and redacted results reuse their shared schemas. The drained Agent and resource catalog namespaces and the old Worker-list App member are removed.

Governance, AEP snapshot, App search and Vault operations use `client.operations[id](input)`, including `usage.read`, `audit.workspace-list`, `audit.server-list`, `evidence.bundle-list`, `evidence.runtime-list`, `permission.workspace-list`, `permission.server-list`, `environment.snapshot-list`, `environment.snapshot-read`, `app.search` and the `vault.*` operations in `vault-operations.ts`. Workspace reads receive `{ workspaceId }`; `audit.workspace-list` also accepts optional `limit` and opaque `cursor` and returns `nextCursor` beside its unchanged `auditEvents` array. Snapshot reads also receive `snapshotId`, search receives `{ query }`, and empty server reads receive `{}`. The former App methods and route mappings are removed.

Material calls use `client.operations[id]` with canonical `material.*` operation ids with complete selector objects and existing optional request-id generation. Former App API Material methods and their orphan input types are removed; response codecs and header request identities derive from the definitions.

Human token lifecycle and bootstrap use the five canonical `client.operations[id](input)` methods. Rotation includes `tokenId` in the logical input; revocation uses `credential.revoke` with the `access-token` kind. Bootstrap returns its first administrator credential once through separately authorized actorless HTTP; administrator bearer and session headers must be absent. The old App methods are removed.

Product diagnostics use `client.operations['diagnostics.app']({})` and `client.operations['diagnostics.setup']({})`. The diagnostics.app client reader accepts a response that omits `build`, so a newer operations CLI can call an older server. A present `build` drops unknown additive keys and still rejects a malformed tag, a malformed commit, or a tag without its commit. An exact commit with a null tag identifies an untagged source build. The server schema continues to require `build` and rejects unknown keys. JSON client methods cover only JSON-bound definitions. `client.app` retains only `downloadWorkspaceExportArchive` for `workspace.archive-download`. Ordinary archive import streams are absent. Artifact import and download use `client.artifactFiles`. Connection probes retain `client.core.meta()` and remain outside operation discovery.

`client.conversationFiles.submit(input, files)` sends the file-body form of the existing `conversation.submit` operation. The caller supplies the complete canonical metadata inventory and retained request id, plus matching ordered Blobs. The binding combines bounded JSON framing and Blob parts without reading whole originals. Callers can first use `client.operations['conversation.submit'](input)` to reconcile an accepted receipt; a fresh nonempty inventory returns `file_input_bytes_required` without effects.

`client.operations['vault.grant-request']`, `['vault.grant-request-list']` and `['vault.grant-issue']` project the supported secret-use workflow. Request and approval do not issue authority. Issue consumes the exact approved request once and returns the actual grant link; unknown state requires readback without a new effect. Server shared-MCP delivery plan and receipt reads remain separate from resolution and upstream work completion. All methods derive from the shared definition table.

Turn feedback responses include ordered attributable `history` and the current rating/note. Submit requests still contain only rating, note and the Turn selector; NanoCore binds the actor. [Core Client Boundary](../../docs/specs/20260528-core_client_boundary.md#turn-feedback-attribution-and-history) owns these semantics.

Provider account login operations use `provider-subscription.login-start` and `provider-subscription.login-cancel`; provider and account selectors remain required.

Thread, Turn, Item and CapabilityCall responses carry the canonical explicit Workspace-or-Server owner. Workspace operation selectors keep their existing request shape. Turn stream classification withholds valid Server-owned terminal payloads on a Workspace subscription, advances their cursor and continues to the exact owning terminal. Run the complete package suite for both Fetch and EventSource boundaries.

Notebook page calls use definition-derived `client.operations['knowledge.notebook.list' | 'knowledge.notebook.create' | 'knowledge.notebook.update' | 'knowledge.notebook.delete']`. List pages carry complete OKF Markdown; create/delete return the existing Notebook publication result. There are no legacy Knowledge entry types or CRUD aliases.

The shared transport validates NanoCore metadata against the current protocol identity before the first effectful request. A mismatch or unreadable metadata refuses locally before sending that command; successful admission belongs to that client instance. Capability discovery remains descriptive and does not substitute for this check.

`client.operations['vault.bootstrap-codex-auth']` acquires the actual human User's Codex harness Login through the existing protected `authJsonBase64` request. It returns the shared redacted Login view. Old callers must omit `expiresAt`, which strict validation rejects, and rerun acquisition; historical Server material is not migrated or promoted. Gateway account operations are unchanged.
