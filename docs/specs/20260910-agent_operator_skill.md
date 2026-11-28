---
status: Accepted
implementation: Implemented
kind: boundary
aspect: architecture
---
# Agent Operator Skill

This specification owns the distributable operations Skill and the administrator CLI that travels with it.

## Scope

This specification owns the `openkit-ops` Skill: installation, configuration, upgrade, diagnosis, recovery guidance, the host capability boundary, migration of user manuals into maintained Skill references, and package completeness. It owns the bundled administrator CLI's process, runtime, discovery, invocation, envelopes, credential handling, redaction, version alignment, and coverage obligations. [Operation Definition](20261002-operation_definition.md) owns online operation semantics.

Does not own:

- The user-facing agent channel. [Remote MCP Interface](20261002-remote_mcp_interface.md) owns it.
- A general shell API, an internal Agent harness, a host credential store, a deployment supervisor, an approval mechanism, release identity, and an automatic maintenance service. Configuration, backup, authentication, Vault, NanoHost, release, and App-update owners keep those contracts.
- Credential eligibility and the administrator rule. [Remote Auth Credential Bootstrap](20260704-remote_auth_credential_bootstrap.md), [Multi-User Workspace System](20260715-multi_user_workspace_system.md), [Workspace Backup, Export, Import, And Data-Root Migration](20260704-workspace_backup_export_import.md), [Pending Requests](20260930-pending_requests.md), [`docs/core/policy.md`](../core/policy.md), and [`docs/core/identity.md`](../core/identity.md) own them. Skill instructions grant no capability.
- A co-deployed coding Agent, autonomous customer optimization, a mandatory second instance, and arbitrary host control.

Core: [`docs/core/architecture.md`](../core/architecture.md), [`docs/core/mediation.md`](../core/mediation.md), [`docs/core/policy.md`](../core/policy.md), [`docs/core/evidence.md`](../core/evidence.md), [`docs/core/vault.md`](../core/vault.md).

## Persistent Worker Environment Procedure
The packaged operations Skill must project [Persistent Worker Volumes](20260910-persistent_worker_volumes.md): prepare and verify the exact image first, preview and authorize affected work, stop/fence prior writers, reuse whole compatible volumes, observe readiness and preserve failure/unknown outcomes. Routine App update is separate from NanoHost update; neither permits volume deletion. Backup claims state execution-host coverage, and whole-storageRef purge requires its explicit authority. The same owned operations are available to internal administration; the Skill gains no Docker-socket or arbitrary-host privilege.

## Contract
`skills/openkit-ops/SKILL.md` is the entrypoint. Canonical English operator material lives in its `references/` directory. Scripts exist only for demonstrated repeatable operations; the package has no daemon, dependency manager, fleet inventory or runtime-specific agent implementation. The installed Agent supplies supported shell/SSH/network tools and current authority. An internal Agent without the required host tools delegates to an authorized execution capability or reports it unavailable; loading this Skill must not pierce Worker containment or supply a Docker socket to NanoCore.

Use public NanoCore operations for running-product configuration and records. Ordinary users use remote MCP or Web. Administrators use this package's CLI for online operations and separately authorized host tools for inspection, installation, process replacement and offline recovery. The package derives its online catalog from operation definitions; it must not maintain a second public operation catalog or credential implementation. Offline procedures remain usable when NanoCore cannot answer.

The bundled CLI belongs to this Skill and is not a separate package. It is used with an administrator token. Its online commands are derived from the operation definitions in [Operation Definition](20261002-operation_definition.md), not copied into a second catalog. It writes one-time secrets to local secret-safe sinks instead of model output. Bootstrap, which uses the bootstrap secret, and offline host procedures, including stopped-server recovery and restore, stay separately authorized. An online route cannot replace them. Covering product operations does not expand this CLI into arbitrary host control. Connection probing for doctor and capabilities uses the existing metadata support binding outside the operation catalog; connection.meta has no operation-catalog row or compatibility alias.

First-release user-facing Skill retirement requires remote MCP guide and reach of every operation admitted by the definition-derived `operationMcpEligible` contract. [Operation Definition](20261002-operation_definition.md#remote-mcp-projection) owns that contract. Person-only credential definitions are excluded as well. Streaming transfers that contract excludes are `workspace.archive-download`, `workspace.backup-download`, Artifact import, Artifact download, and `artifact.version-file-commit`. Web and administrator CLI cover file transfers; authorized operator procedures cover one-time-secret results. Discovery and dispatch reach do not override an owner-required refusal or prove domain execution. The accepted exception is recorded in [Streaming Archives Use Web And Administrator CLI](../decisions/20261003-streaming_archives_use_web_and_admin_cli.md).

The accepted target is that a currently usable administrator credential, the administrator's Web session or an administrator bearer, is eligible for every operation, including operations on other users' resources, through one rule in the existing authorizer and not through a second permission model. That eligibility includes recovering a resource another user deleted, reading other users' private Threads and private-derived content, answering approvals raised to other users, archive download of any Workspace, and managing the administrator's own access tokens. Attribution stays truthful. The administrator is the recorded actor and does not impersonate the affected user, and a recovered resource returns to its original owner. Per-effect authority objects, such as approval records and Vault grants, still exist and are checked, and the administrator may create or issue them. Credential limits and the sandbox boundary are unchanged. A read-only credential stays read-only, revocation and expiry apply, and the sandbox boundary applies to every actor. Administrator eligibility follows each operation's descriptor and its per-effect authorization. It does not make a person-only operation eligible for remote MCP. `docs/core/policy.md` owns this rule as Administrator Eligibility. [Remote Auth Credential Bootstrap](20260704-remote_auth_credential_bootstrap.md), [Multi-User Workspace System](20260715-multi_user_workspace_system.md), [Workspace Backup, Export, Import, And Data-Root Migration](20260704-workspace_backup_export_import.md), `docs/core/identity.md`, and [Pending Requests](20260930-pending_requests.md) apply it at their boundaries. The rulings are recorded in [Operation Definition Rulings](../decisions/20261002-operation_definition_rulings.md) and [Administrator Authority](../decisions/20261002-administrator_authority.md).

Routine update guidance targets NanoCore and Web together. Before prepare, the authorized host operator verifies the target release archive checksum and replaces the installed helper with its reviewed bytes. The procedure preserves protected configuration and verifies helper identity through status. The App update does not replace its helper. Maintenance guidance uses `app-update.preflight`, retains its content-free counts and observation time, and names the final recheck and residual admission window. The Agent presents the complete prepared approval summary before requesting exact administrator consent. NanoHost installation, image supply and recovery are clearly separate procedures requiring their own task scope. A single persistent deployment is the normal target; no second instance or second machine is required. Additional staging is optional when a particular destructive, isolated or container-owning check needs it.

Every executable procedure states its prerequisites, target identity, effects, success observation and failure/recovery action. Offline recovery through the existing release-image `openkit-operator` executable requires a working container runtime and the selected compatible App image already available locally or explicitly acquired; it does not require the target NanoCore process to run. Source procedures explicitly acquire the selected checkout and its toolchain. Current credentials and data are reused; credential material stays in protected files or existing secure stores, never prompts, argv, logs or evidence. Recovery does not mean bootstrap replay, direct live database mutation, Vault key regeneration or silent loss of user work. A changed image is not proof that data migration is reversible. A procedure that cannot establish safe preconditions stops before its dependent effect and retains the deciding non-secret observation.

Procedures retain exact source/image and current boot identity where relevant. Existing public Audit, Usage, Task and Artifact records remain product evidence. Host observations remain external evidence until explicitly recorded through an existing public owner; neither a successful shell exit nor a receipt rewrites interrupted product work as completed.

## Manual Migration And Maintenance
Move maintained user/operator instructions from `docs/manual/` into Skill references and update current inbound links. The old manual directory retains its discovery README and any single-source pointers needed by frozen historical links, not parallel instruction pages or placeholders claiming implementation. All migrated manuals, including the product-use overview, belong to `skills/openkit-ops/references/`. Remote MCP guide supplies product workflow, knowledge, exact human decisions, recovery and acceptance guidance; maintained product-use references explain the same user intent without copying operation schemas. A topic has one maintained source. Unsupported roadmap behavior is identified as unavailable, not presented as an executable procedure.

`docs/documentation-model.md` owns the resulting non-authoritative operator-reference type and localization rules. Repository cookbooks retain developer procedure ownership. A release packager may copy a required cookbook into the Skill as a generated projection with explicit provenance, but it must not introduce another independently maintained copy or require unresolved repository-relative links in the installed archive. Generated files are recreated from their source, never hand-maintained. Product Vision is unchanged.

A relevant runtime, CLI, configuration or deployment change updates the affected Skill reference in the same slice. Replacing the installed complete package is the upgrade lifecycle; there is no in-place self-modifying Skill code, installed-source merge, compatibility alias or automatic rollback of user data. Unknown versions, missing files or an unsupported host yield a specific unmet prerequisite, not a speculative repair.

## Release And Acceptance
The release-management owner distributes a separate `openkit-ops-skill-<tag>.tar.gz` containing the complete `skills/openkit-ops/` tree, repository license, and reviewed `scripts/docker/app-update-helper.py` bytes from the selected release revision, under the same source tag and checksum verification as other portable assets. The [Release Management archive-composition rule](20260829-release_management.md#release-assets) owns this envelope and requires publication verification to refuse missing or non-regular helper files and bytes that differ from the reviewed release checkout. Local source packaging uses the same tree and verification. Packaging or installation does not start a service, enroll NanoHost, acquire privileges or mutate product state.

Acceptance requires a complete archive used from outside the checkout, resolvable internal reference links, current commands and declared runtime requirements, and a fresh Skill-capable Agent completing a bounded authorized operator task using only that package and normal host tools. An offline recovery procedure must remain readable and executable without the target NanoCore. Validate secret handling and the actual effects of any supplied script using the lowest sufficient regression; do not treat Skill metadata validation as behavioral proof.

### CLI command contract

The CLI exposes these command families and local discovery forms:

```text
openkit --help
openkit help [command]
openkit doctor
openkit ops search <query> [--schema]
openkit ops describe <operation-id> [--schema]
openkit ops call <operation-id> --input -
```

`openkit doctor` reports separate service availability, product-work readiness, update readiness and maintenance safety. It reads authorized App diagnostics and the content-free App-update preflight. Unavailable evidence stays unknown and never becomes a ready claim. Execution-host readiness includes observation age and states that it is not a live probe. `freshEmpty` is not deployment-wide idleness. `openkit doctor` validates executable version, endpoint configuration, reachability, authentication availability, NanoCore readiness, and capability compatibility without invoking a mutating product operation; normal authentication last-use and audit recording may still occur.

`skillCompatibility` reports the local interface version, expected and observed NanoCore protocol versions, and the compatibility decision. An exact protocol match can carry named limits when App readiness or maintenance preflight evidence is unavailable. A protocol mismatch returns the typed incompatibility with its version-based reason. `appUpdateAvailability` uses the same boot-bound transport presence and administrator admission as App-update preparation. It reports configured, unconfigured, denied, or unknown. Preparation still decides host and candidate qualification. When authorized diagnostics identify the running release, doctor compares its tag with the OpenKit repository's latest stable release through a bounded, unauthenticated publication read. Publication failure leaves newer-release availability unknown. The read supplies no update authority.

`openkit ops search` returns operation ids and one-line summaries by default. Search supports operation id, capability group, summary text, and bounded discovery aliases. Update, preflight, caller identity, connection, and version terms lead to the relevant existing operations. Aliases affect discovery only; they never create another operation identity or dispatch path. `--schema` explicitly requests the full shared schemas.

`openkit ops describe` returns one operation's description, mutating flag, sensitivity metadata, required actor/capability summary, and a compact input contract. The compact contract identifies required fields, accepted value kinds, and constraints without expanding nested schema internals by default. `--schema` returns the full shared JSON input schema. Both forms derive from the same definition.

`openkit ops call` reads one strict flat JSON object from stdin, validates it against the shared operation schema, invokes the public client mapping, and writes one JSON result envelope. Flat means that path scope, query, and body fields share one top-level namespace instead of `params`, `query`, or `body` wrappers; nested product values explicitly required by the referenced schema remain valid. The catalog rejects unknown fields and maps the validated fields to the referenced Core Client method.

`--help`, `help`, and per-command `--help` are local, successful discovery commands. They name supported commands, show strict stdin JSON examples, and show the update sequence through search, describe, and call. Help requires no endpoint or credential and performs no network or product effect. Discovery and help retain the JSON envelope contract. These corrections address the observed operator failures in [#236](https://github.com/lingkaix/openkit/issues/236), under [the accepted owner alignment](../decisions/20261015-operator_cli_discovery_and_caller_read.md). They add no hand-authored business subcommand tree.

### Current caller and retained-work read

The definition-derived `caller.read` operation returns the authenticated caller's non-secret `userId` and `credential: { kind, scope }`. The credential fields project existing authentication facts and grant no new scope. They contain no credential value, contact information, credential location, or authentication payload. This read accepts no user selector and creates no principal or durable state.

An optional exact `workspaceId` requests one content-free retained-work observation for a pre-existing Workspace owned by that caller. Omission returns caller metadata only. The optional `workspace` result contains `workspaceId`, actual `ownerUserId`, actual `membershipStatus`, the current `accessCause`, `observedAt`, and `counts: { threads, turns, items, artifacts }`. Counts cover only records currently readable by that caller under their existing source audiences. The operation refuses a missing, inaccessible, or other-owned Workspace without disclosing its content. It does not enumerate all administrator-readable Workspaces or provision a default Workspace. Repeated explicit reads can compare selected owned Workspaces before and after update; counts alone do not prove content equality or replace public reads of selected retained records.

Existing Identity and credential owners define `kind` and `scope`; no new credential class is introduced. The membership projection is `active`, `removed`, or `null` when no relationship exists. `accessCause` distinguishes `membership` from `administrator`; administrator eligibility never changes actual ownership or membership into an owner role. Existing Workspace list and read results preserve that same distinction. [Multi-User Workspace System](20260715-multi_user_workspace_system.md#workspace-membership) owns these relationships, and [Core Policy](../core/policy.md#administrator-eligibility) owns administrator eligibility.

Each read rechecks current authentication, credential limits, Workspace lifecycle, and source audiences. Revoked or expired credentials fail under their existing owner. Missing or unavailable count evidence returns a typed failure, never a fabricated zero. Restart recomputes from canonical records; there is no retained summary, continuity flag, or repair workflow. This is the minimal [#235](https://github.com/lingkaix/openkit/issues/235) projection accepted in [the owner alignment](../decisions/20261015-operator_cli_discovery_and_caller_read.md).

Acceptance covers local help without credentials, compact discovery without nested schemas, full-schema opt-in, useful update aliases, and unchanged canonical invocation. Caller checks cover metadata-only omission, one explicitly selected owned Workspace, actual ownership distinct from administrator access, current audience-filtered counts, and rejection after revocation. Secret values and another user's private records must never enter any result or diagnostic.


### Output and error envelopes

Every CLI command that completes writes exactly one JSON object to stdout.

A successful operation uses:

```json
{
  "ok": true,
  "command": "ops.call",
  "operation": "workspace.list",
  "requestId": "...",
  "data": {}
}
```

A failed operation uses:

```json
{
  "ok": false,
  "command": "ops.call",
  "operation": "workspace.list",
  "requestId": "...",
  "error": {
    "code": "...",
    "message": "...",
    "details": {}
  }
}
```

Every envelope includes `ok` and `command`. The `command` value is one of `help`, `doctor`, `ops.search`, `ops.describe`, or `ops.call`; `operation` is present only for `ops.call`, and `requestId` is present whenever the command issued or attempted a NanoCore request.

Diagnostics that are not part of the result envelope go to stderr and must remain redacted.

Exit status is `0` for success, `2` for local input or usage failure, `3` for a connection failure or for HTTP 401 or HTTP 403, `4` for any other typed NanoCore rejection, and `1` for an unexpected internal CLI failure.

The CLI generates an idempotency request id for mutating operations when the public operation permits client generation and the caller did not supply one. The generated id is returned in the envelope.

SIGINT or a transport abort stops only the local wait and must not be reported as product cancellation. Product cancellation or interruption requires an explicit catalog operation followed by a durable state read; the CLI does not infer the remote outcome from local process termination.

Workspace Knowledge, Server Knowledge and User Memory `ask`, `tell` and `maintain` calls execute bounded Knowledge Manager work. Their CLI transport uses a finite invocation-local envelope greater than the role budget, without changing the global dispatcher or unrelated operations. An already known admitted budget receives a fixed 60-second margin; current strict request inputs carry no admitted budget, so the fallback is 660 seconds. Do not query or invent a budget field to widen a request. The envelope covers the entire wait, including headers and body, preserves existing caller cancellation and routing. The shared JSON transport may resend a definite pre-effect capture refusal under [Core Client Boundary](20260528-core_client_boundary.md); no uncertain effect is replayed and no other operation is retried. A locally expired or aborted wait is a connection failure with an unknown remote outcome; inspect existing records before any new request.

### Authentication and secret handling

The CLI accepts the NanoCore endpoint from non-secret configuration, including `OPENKIT_NANOCORE_URL` for explicit process configuration.

Every networked CLI request must send stable Core Client audit metadata with channel `openkit-cli` and source `agent-skill`. Host-specific detail may be added only through an existing bounded metadata field and must not replace those stable interface labels.

Persistent bearer credentials are resolved from the supported local credential store keyed by NanoCore endpoint under `docs/specs/20260704-remote_auth_credential_bootstrap.md`: OS keychain first, with only its explicitly permitted encrypted fallback and degraded-storage warning when no keychain is available. `OPENKIT_NANOCORE_TOKEN` may remain an explicit ephemeral automation override, but it must never be printed or copied into Skill context.

Append `--credential <name>` to `openkit doctor` or `openkit ops call <operation-id> --input -` to select an existing named credential for that invocation. Omission retains ordinary endpoint administration resolution. Search, describe and help remain local and accept no credential selector. Local-only and actorless bootstrap calls reject the selector. The name follows the credential owner's validation and exact endpoint identity. A non-empty `OPENKIT_NANOCORE_TOKEN` with a selector returns `invalid_configuration`; an invalid name returns `invalid_credential_destination`; unavailable named storage returns `credential_unavailable`. These are local exit-2 failures before network contact. Doctor reports the non-secret authentication source `named-store`. Server denials and transport failures retain their existing codes and do not trigger credential fallback. The Skill may use this path for explicitly scoped member calls when remote MCP credential delivery is unavailable. It must inspect the caller and use the same explicit selector for each member invocation.

Except for the explicit ephemeral `OPENKIT_NANOCORE_TOKEN` automation override, secret input must use stdin or a platform credential mechanism. Secret values must never be accepted through command arguments.

`token.create` and `token.rotate` project their same canonical operation ids through `client.operations` only with an explicit non-reserved local `destination` name under the named credential storage contract in `docs/specs/20260704-remote_auth_credential_bootstrap.md`. Their strict flat stdin inputs combine the complete shared operation input, including `tokenId` for rotation, with `destination`; the CLI removes only the local `destination` before invoking the public client. Both require deployment-admin authority in server mode, which the CLI supplies through a server-admin bearer token. NanoCore remains the authorization owner; local-mode and insufficient-authority rejections propagate unchanged. Existing credentials are listed and revoked through `credential.list` and `credential.revoke`.

Create and rotate MUST preflight named storage before requesting issuance and MUST write the one-time secret only with `credentialStore.writeNamedToken({ baseUrl, destination, token })`. Success returns `{ record, credentialStorageBackend, destination }`, plus `rotatedRecord` for rotation, and never the raw token field. The endpoint administration credential MUST NOT be changed or selected implicitly. Missing storage or preflight failure returns `credential_storage_unavailable` before issuance. Storage failure after issuance returns `credential_storage_failed` with a redacted statement that NanoCore already issued the token and inventory must be inspected before a new request; it does not claim rollback or recoverable secret material. Transport aborts or unknown outcomes require inspection, not automatic replay.

`credential.delete` is the local-only credential deletion projection. Empty strict input deletes only the endpoint administration credential. The optional strict non-secret `destination` field selects one named slot for the resolved endpoint and invokes the credential owner's `deleteNamedToken`; the result exposes only its deletion boolean. The `--credential` authentication selector remains invalid for this local-only operation. Server Token revocation remains with `credential.revoke`.

Bootstrap consumption retains `credentialStore.writeToken({ baseUrl, token })` for the current endpoint credential and returns only redacted storage metadata, or fails closed with a typed setup error when secure storage is unavailable. Generic create/rotate MUST NOT reuse that destination. One-time secret material must never be printed into normal agent-visible output.

Redaction applies to stdout, stderr, errors, operation traces, test evidence, Skill examples, artifacts, knowledge, and audit summaries.

CLI result redaction removes credentials and secret material, not generic absolute-path text. NanoCore's authorized operation projections own the non-exposure of private host layout and internal routes; the CLI preserves paths, quoting, and syntax in authorized configuration documents and review patches so these product contents remain usable. This does not authorize new filesystem access, expose private projection fields, or relax Token, provider-secret, runtime-credential, or one-time-secret protection. Missing or failed authorization remains a server rejection; the CLI must not reconstruct withheld content. This presentation rule creates no durable state or new lifecycle, and applies equally to fresh reads and retries.


### Runtime, Coverage And Version Alignment

The reason and boundary for the local Skill staging helper exception are recorded in [Ecosystem Skill Import And Local Staging](../decisions/20261016-ecosystem_skill_import_and_local_staging.md).

The complete operations Skill contains its executable under scripts and is installed or replaced as one versioned unit with its references and definition-derived catalog. The single-file JavaScript executable requires Node.js 24 or Node.js 26, stdin, stdout, stderr, process exit status, and protected local credential or environment storage. It requires no runtime package installation, node_modules, source checkout, daemon, interactive shell, subscription transport, general dependency solver or compatibility range system. `workspace.archive-download`, `workspace.backup-download`, Artifact import, Artifact download, and `artifact.version-file-commit` use bounded local-file streams. `workspace.backup-download` is exposed through `client.operations` and its result is a stream. `artifact.version-file-commit` uses `client.artifactFiles.commitVersion`. Event subscription is not a CLI mode. Artifact import reads a caller-selected regular non-link source and lets its canonical owner verify declared size and digest. Artifact download creates an exclusive destination and verifies the streamed size and SHA-256 before reporting success. An existing destination is refused. A stream, digest, identity or disk failure reports failure and may retain a partial destination for explicit inspection; retry does not overwrite or silently repair it. Current server authorization, immutable version selection and receipt/recovery semantics stay with the Artifact owner.

The CLI invokes product operations only through public Core Client and shared schemas. For caller-side local Skill upload, it may share the existing stateless Skill source parsing, discovery, bounded local-file staging and tree validation helpers with the catalog. This exception includes no catalog storage, authority, publication, network acquisition, runtime or Worker adapter implementation. The installed CLI bundles those helpers and has no NanoCore checkout dependency. One online invocation maps to one public operation plus required local credential or file handling, except that a Material revision read or save performs the `material.read` sensitivity preflight before the selected operation, and Material creation checks input sensitivity locally. Multi-step workflows remain separate agent calls. The definition owns identity, summary, mutation posture and schemas; the projection retains capability group, actor summary, input/output sensitivity and redaction. Local-only entries state their reason. No registration framework, plugin execution layer, second SDK, raw HTTP caller, arbitrary shell/filesystem access or business-logic mirror is admitted.

Every public App API operation and typed Core projection intended for a user or operator has one unique CLI mapping or one explicit machine-checked exclusion with a reason and owning specification. Compare the checked OpenAPI operation ids and full composed definitions with the CLI mappings, and resolve typed Core references against existing methods and protocol schemas. Missing, duplicate, overlapping or unjustified dispositions fail the guard. Effort or infrequency alone cannot justify exclusion. Connection metadata remains a support probe and event subscription remains outside bounded CLI invocation; no second catalog is introduced.

Public dashboard, search, runtime-target and Worker reads retain their existing authorization, missing/restricted detail, private Thread and Artifact audience, audit.read usage boundary and redaction owners. Worker records do not expose ordinary native runtime/session identifiers or infer process liveness, assignment or model identity. Administrator eligibility keeps truthful administrator attribution; ordinary session-only bearer refusals stay with credential owners. The Goal definition module and the provider-subscription definition module retain those operation identities, without aliases or provider-specific commands.

Doctor reports the local interface version, connected NanoCore contract version or capability digest, and a typed incompatibility when the required public contract is absent. Keep exact supported contract identity. Local parsing success never grants authorization; NanoCore owns transitions, actor authority, approval, idempotency, audit, persistence, recovery, scheduling and execution. Former user-facing stdio MCP and the retired user-facing Skill variants remain deleted without compatibility paths. Worker capability supply is unchanged.

Focused tests cover parsing, strict flat inputs, shared schema refinements, mapping, output validation, envelope/status/request identities, redaction, local aborts, credentials and version refusals. Preserve whole-public coverage, named storage preflight before issuance, redacted post-issuance unknown/failure outcomes and existing bootstrap/server-auth proof. A representative administrator-server CLI story proves doctor, mutation and durable read. Execute the packaged CLI outside the checkout under supported Node; package metadata is not behavioral evidence.

## Implementation

- `skills/openkit-ops/`
- `skills/`
- `packages/core-client/`
- `packages/app-api-schemas/`

## Implementation Gaps

None.

## Decisions

- [Streaming archives use Web and the administrator CLI](../decisions/20261003-streaming_archives_use_web_and_admin_cli.md)
- [Operation definition rulings](../decisions/20261002-operation_definition_rulings.md)
- [Administrator authority](../decisions/20261002-administrator_authority.md)
- [Operator CLI discovery and caller read](../decisions/20261015-operator_cli_discovery_and_caller_read.md)
- [Ecosystem Skill import and local staging](../decisions/20261016-ecosystem_skill_import_and_local_staging.md)
