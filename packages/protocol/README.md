# @openkit/protocol

The Workspace invitation preview uses the same User scope and invitation response policy as redemption. Its live display fields belong to the [App API schemas](../app-api-schemas/README.md).

Item `ingress` is an optional closed Core receiving fact: `api`, `remote-mcp`, `channel`, `provider`, `tool`, `import` or `core`. It is not client/model authorship and cannot be rewritten by a lifecycle revision. Historical absence stays absent. Turn and AgentSession `externallyInfluenced` are optional sticky context facts; missing means influenced, never an implicit false default. Only Core can establish known-clear input, and these facts grant no authority. [Runtime Security E9](legacy:docs/specs/20261109-runtime_security.md) owns receiving, inheritance and restrictive use; schema acceptance alone does not qualify continuity or activate the gate.

Ordinary product SSE adds `item-preview` with at most 4 KiB of exact UTF-8 body text, field, side, original byte size, truncation flag and an exact Workspace/Thread/Turn/Item body selector. Its selector must match the envelope lineage. This outward projection does not extend the native retained event grammar or grant body access. Ordinary Turn event projections carry headers with empty Items.


`ProductTurnErrorSchema` adds optional server-authored presentation to outward Turn reads and ordinary SSE. It carries one closed error class, a bounded summary and exact owner inspection actions. `TurnErrorSchema` retains its original code/message/explanation boundary. This package validates the wire shape and performs no classification; NanoCore owns that projection (`docs/core/architecture.md`). An error origin does not establish effect certainty or permit a retry.

`@openkit/protocol` defines shared OpenKit Core schemas, request payloads, event envelopes, and JSON Schema outputs for product surfaces, public transport bindings, and runtime adapters that project into stable OpenKit protocol records.

The TypeScript and Zod schemas in this package are the machine-readable source of truth for stable shared protocol records. Generated JSON Schema files are same-release projections that preserve representable structural constraints; when standard JSON Schema cannot express a Zod cross-field refinement, the generated artifact documents that boundary and consumers must use the canonical Zod schema for authoritative validation. App-specific read models, transport routes, and runtime-native payloads remain projections outside the package.

When you define a major union, use a discriminated union with a stable discriminator such as `type`, `kind`, `status` or `event`. Give durable records, mutation requests, mutation responses and event payloads separate named schemas. Encode timestamps as strings on the wire.

An AgentSession has a required, non-null Thread ID for its lifetime. The Workspace owner verifies that the Thread exists in the selected Workspace.

A user-message Item preserves the submitted text, including an empty string. The receiving Turn owns file inputs and History records the selected Artifact versions. A Policy subject for a direct Task names the Worker Agent as principal and the original delegating human in `onBehalfOf`.

## Scope

- Core protocol records, commands, events, errors, and conformance fixtures.
- TypeScript and Zod schema sources.
- Generated JSON Schema outputs derived from the Zod source.

`Thread.entryPath` is a required immutable server-authored routing discriminator. Storage cutover explicitly stamps historical records as `conversation`; public create and update commands cannot set it.

The shared entity ID codec covers `host`, `hepoch`, `sbx`, `sbxi`, and `wkr` in canonical lowercase UUIDv7 form. Each owning contract defines who issues its ID and when. [Protocol Identifiers And Enums](legacy:docs/specs/20261021-protocol_identifiers_and_enums.md#host-sandbox-and-worker-identities)

## Commands

- `pnpm --filter @openkit/protocol test`
- `pnpm --filter @openkit/protocol test:coverage`
- `pnpm --filter @openkit/protocol typecheck`
- `pnpm --filter @openkit/protocol build`
- `pnpm --filter @openkit/protocol generate:schema` rewrites the checked-in JSON Schema projections after a Zod source change; `node scripts/check-generated-files.mjs` compares them read-only from the repository root.

Thread visibility is explicit and immutable. Private Threads require `privateOwnerUserId`; shared Threads omit it. Public creation defaults to private and binds ownership to the requesting user; formal Task/Goal callers request `visibility: workspace` at creation. Personal Workspace conversations and administration stay private.

Approval-decision Items permit human decisions and narrowly identified `nanocore-repo-push-policy` system grants. The system actor is retained only to validate historical completed Items; no host-push grant producer or executor remains. Canonical Zod validation enforces that system actor’s permitted decision.

`src/requests/pending-request.ts` owns the user-input answer and pending-request withdrawal command schemas, inferred types and shared outcome schema alongside the approval response command. These Core payloads strip additive envelope fields while retaining their existing closed lifecycle values.

This version starts from a new data root and does not read earlier-version data ([Earlier-Version Data And Sessions Are Not Carried](legacy:docs/decisions/20260930-earlier_version_data_not_carried.md)). [Protocol](../../docs/core/protocol.md) owns the live approval-decision rule, and [Pending Requests](legacy:docs/specs/20260930-pending_requests.md) owns pending requests.

Agent catalog `kind` is a role, with null for supply that does not declare one. Product surfaces display that absence as Worker without inferring a role from the runtime. Catalog entries remain summaries and carry no private launch configuration.

`TurnErrorSchema.explanation` preserves a closed normalized Git fetch observation through Turn read/list and terminal-event projections. `GitFailureExplanationSchema` permits only fixed categories, a bounded UTC timestamp and typed completeness/status fields; authoritative Zod validation rejects contradictory code/status/subprocess combinations that generated JSON Schema cannot fully express. Worker policy-denial claims and arbitrary diagnostic text are not admitted.

`src/common/reasoning-effort.ts` exports `REASONING_EFFORT_LEVELS` and `ReasoningEffort` as the single Core effort vocabulary in ascending fitting order. Metadata and inference consumers use this export rather than authoring another level set.

`ReasoningEffortSchema` validates explicit Turn preferences using the canonical vocabulary. `turn.start`, canonical Turns, terminal events, and product Turn projections preserve optional `reasoningEffort`; retained absence stays absent. Turn admission freezes the preference and command identity includes the supplied field.

CapabilityCall admits optional namespaced extensions. `openkit.gateway/routeLineage` defines unavailable members and reached attempts with closed failure and terminal-result values; unknown extension namespaces are ignored, while unknown values in the recognized core fail validation. The canonical system-prompt digest restriction remains unchanged.

`GitFailureExplanationReaderSchema` strips descriptive additions, including nested evidence, while preserving code/status/subprocess relationships. `GitFailureExplanationSchema` remains the exact producer assertion.

`src/common/object-reference.ts` owns local `{scopeId,objectId}` references and the sole canonical `openkit:` URI codec. Knowledge page/raw scopes include the exact `kb` identity; `KnowledgeBaseIdSchema` admits independent UUIDv7 only. Skill catalog targets use `skill/server` or `skill/workspace/<workspaceId>` and the existing catalog entry selector, with a required exact SHA-256 version pin in URI form. The shared parser also admits Artifact, Material, Turn input and retrieval-trace targets. It validates identity and encoding without resolving bytes or granting access. [Core Protocol](../../docs/core/protocol.md#scope-qualified-object-references) owns the meaning, the refusal rules and the URI text form; this codec owns the exact scope and object grammar. `src/common/content-reference.ts` provides the shared captured-original projection with half-open byte offsets or one-based page coordinates. A null range denotes the whole source. Time and frame variants are deferred until a producer needs them; Storage validates current owner/base/mount bindings.

`formatReferenceUri(reference, contentDigest?)`, `parseReferenceUri(uri)` and `ReferenceUriSchema` share one canonical `openkit:<scopeId>/<objectId>` serialization. Object path segments use RFC 3986 escaping with uppercase percent bytes and one decoding pass. Unicode identity is preserved without normalization; encoded separators, unsafe paths and alternate encodings are refused. A literal percent filename can round-trip once. An optional `@sha256:<hex>` pin returns as separate `contentDigest` evidence beside `reference`; it never changes the reference pair. `RawContentReferenceSchema` admits exact raw-content identities. No legacy scope, alias, converter, URI authorization or content reader is added.

`knowledge.notebook.list` returns the retained default `knowledgeBaseId` even when its page list is empty. Consumers use that exact base to compare page references; a matching page path alone cannot establish the same target.

`ContentReferenceSchema` is the shared original-content descriptor imported by Storage and retrieval projections. Its `KnowledgeContentReferenceSchema` case retains an exact real Knowledge Base, raw-byte digest, captured owner/mount/path locator, explicit nullable byte/page range and observed availability. Knowledge Source pointers select that same case. Its `NativeContentReferenceSchema` case retains explicit `knowledgeBaseId: null` only for Server or Workspace `backend-evidence` mounts and `sha256/<digest>` paths, with whole-source or byte ranges. It adds no Knowledge Base, URI codec or access grant. Both cases strip descriptive additions and refuse unknown core variants or unsafe paths. Resolution checks the current owner, mount and access; Knowledge resolution also checks the exact base. Time and frame ranges are deferred until an active producer requires them. A pointer-page digest never replaces its original-content digest.

`src/common/entity-id.ts` owns shared independent entity allocation and canonical identifier checks under [Protocol Identifiers And Enums](legacy:docs/specs/20261021-protocol_identifiers_and_enums.md#ids). Independent IDs use prefixed UUIDv7; declared derivations use the fixed per-kind UUIDv5 namespace and complete immutable JCS name. The synchronous codec works in Node and browsers. It rejects invalid timestamps, entropy failures and non-JSON name values before returning an identity. Named-kind boundaries use its checks; excluded request IDs, authored selectors, Light App app/record UUIDs and native references retain their owners. The UUID shape supplies no permission, replay proof or record chronology.

Core identifier schemas include `AutomationIdSchema` because Protocol owns the `auto` entity kind (`docs/core/protocol.md`). This adds no Automation lifecycle or App runtime configuration schema to the Core package. Conformance fixtures use current canonical identities; explicit malformed and wrong-kind regressions remain separate from positive fixtures.

A retained Task-to-Goal status Item keeps its immutable `goalId` separately from its opaque Item identity. Ordinary status Items omit this field. The [Task Mode owner](legacy:docs/specs/20260704-task_mode_worker_delegation.md) owns exact replay admission and derived names.

`Turn.fileInputs` is the optional ordered inventory of exact original conversation files. Its immutable array position is the input ordinal; names are display metadata and never path segments. Canonical original bytes remain under the receiving Turn outside its JSON record. Retained absence means no file inputs. New request validation and current admission belong to the conversation and storage owners; this inventory grants no access or Worker delivery.

`context-summary` is an additive known Item variant with completed continuation text, required `strategy: rolling | compaction` and producing `logicalModelId`, an environment digest and an exact source range. Rolling covers admitted continuity history; compaction covers only committed Items in one bounded run. It preserves the closed Item discriminator and required source/evidence digests; unknown descriptive additions remain ignorable. Original Items remain canonical. [Context Management](legacy:docs/specs/20260902-agent_runtime_context_compaction.md#source-bound-summary-items) owns production and current-source validation.

`Turn.internalExecution` retains the internal role, logical model, context strategy and threshold, with the selected `profileId` (null for caller defaults) and effective initial model-turn, Tool-call and deadline limits. The new descriptive fields are optional on reads; absence stays absent and supplies no execution authority. Knowledge Manager inputs also retain notebook owner/base, trigger, instructions and the processed Item ranges. The existing Status Item may retain a native Knowledge maintenance outcome; model prose cannot replace that outcome. `CapabilityCall.extensions` admits `openkit.knowledge/delivery` for the exact delivered answer string. These additions create no execution or delivery store.

`KnowledgeNotebookPageSchema` projects only id, path, complete OKF Markdown and its exact contentDigest. The containing Notebook read owns Knowledge Base and notebookRevision. Workspace resources use this same page shape; no KnowledgeEntry DTO or openkit_entry_kind type system is retained. The OKF type remains inside its authoritative bytes.

`KnowledgeNotebookCommitMetadataSchema` validates the optional retained `schemaVersion: "openkit-knowledge-notebook-commit-v1"` header and projects historical admission facts; Notebook writers always emit it, while readers accept historical absence and reject unsupported explicit markers.

`src/common/retained-format.ts` supplies the single retained marker helper: `writeRetainedV1` emits `schemaVersion: 1`, and `readRetainedV1` checks that exact marker before its family decoder runs. Stored schemas remain with their persistence owners; wire schemas, content versions and digests do not select a retained decoder. The v1 marker remains 1; a future family format must select its own decoder rather than bump the shared constant.

`AuditEvent.authentication` is optional, closed non-secret attribution: local/session/token credential kind and nullable canonical access Token or authentication Session record id. It carries no channel, credential value or hash. Its generated JSON Schema and conformance tests enforce the same boundary; imported identity remains historical, not an authorization binding.

`ThreadSchema`, `TurnSchema`, `ItemSchema` and `CapabilityCallSchema` use the single `WorkOwnerSchema` union: `{ kind: 'workspace', workspaceId } | { kind: 'server' }`. Item variants are declared once. Records reject a top-level Workspace selector; Workspace-scoped commands and SSE addressing keep their existing selectors. Server Threads require Server visibility, and Turns and Items retain the same owner. `workspaceIdForOwner` refuses Server ownership when a Workspace consumer requires an address. Server transcript envelopes and usage measurements keep their existing contracts. Current administration and membership admission remains outside record parsing.

`models/policy-v1.ts` holds schema-only retained Policy contracts: statements and lifetime, subject, mediated PermissionDecision, safe invocation evidence, and Policy candidate/outcome. Native configuration and Policy owners supply writers and validators; this package owns no store, evaluator or activation. `schemaVersion: 1` identifies retained shape, while exact content digests identify Policy and statement revisions. Unsupported authority declarations cannot become active through schema acceptance. Scope subjects include an exact `process` selector with Workspace, Thread and Turn identities; native admission permits it only on permission prohibitions. Principals, authors and delegation recipients remain human or agent. A `quarantine` container requires a Server owner and the original AuditEvent identity; native admission permits that lifetime only on an ordinary prohibition without `notAfter` or `uses`.

Policy Tool permissions retain their exact Workspace, server and Tool once in the statement's `mcp-tool` resource scope. The ordinary grant carries no second Tool-name selector. Unknown grant kinds and authority-bearing fields fail validation; this pre-stable simplification adds no legacy reader. Permission activation remains with the native Policy owner.

The Policy v1 mode contract mapping fixes the current I16 input/output contracts. The additive `POLICY_OPERATION_REFERENCE_INPUT_V1` label names the reference-only summary used by other operation consumers; it adds no record, schema or enum. Supported stages, participants and gate outcomes remain facts of the existing operation definition. Bindings, decisions and invocations retain operation/stage without a repeated point string. PermissionDecision owns the Policy snapshot and projects its enforcement point and subject summary (`docs/core/policy.md`). Policy proposal diff/classification are computed from candidate/base. Goal delegation and agent-principal declarations arrive additively with their native consumers; these new families are absent from the reset shape slice.

The additive Goal-domain family uses `PolicyDelegationV1Schema` with `purpose: goal-domain` and required Workspace, Goal, Plan version/digest and approval-request source. The existing Pending Request retains the full inactive statement and its content digest beside the Plan. The Protocol package validates the declaration only; native publication and the Goal owner supply activation and current authority. Agent-principal declarations are supplied by the additive I16 gate consumer described below.

`ArtifactVersionRecordSchema` retains one exact Artifact snapshot and only its actual producing actor and publication Thread/Turn beside it. `ArtifactVersionSchema` describes the derived public summary: identity, Workspace, content version, title, summary, content digest, parent, mutation request and accepted time come from the snapshot. Physical descriptors use the shared retained-v1 `schemaVersion` codec.

Policy grants cover ordinary permissions, exact Agent processes and finite Worker Git-read maintenance. Storage access remains with its Knowledge and runtime consumers; there is no Policy storage-lease grant.

The scope-owned Policy grammar also includes non-grant managed-boundary statements, exact agent-process permission constraints and finite worker-git-read-maintenance constraints. Scope supplies the responsible human and exact native target; lifetime.notAfter supplies finite expiry, and state supplies activation. The native Git grant carries only the endpoint, network-grant, repository, binary and start-time bounds that the common selectors cannot express. A boundary has no subjects or actions and cannot grant a right. The Policy/configuration owners must join their current-authority, writer, Kernel and portability consumers in one cut before these formats activate; schema acceptance alone is not authority.

The additive `PolicyAgentPrincipalV1Schema` supplies the I16 agent gate's identity, immutable creation attribution, responsible human and single responsibility edge in the existing Policy collection. Human configuration preparation writes it; native current-chain and exact-domain validation reads it. The binding's agent participant version pins the declaration digest. `PolicyAgentGateOutputV1Schema` validates only transient allow/deny/escalate assessments; existing invocation records retain their digest and actual agent subject without a new output store. Agent activation requires native human confirmation and completed shadow evidence; schema acceptance grants nothing.

UsageRecord keeps logical modelId and adds nullable providerModel for the actual resolved provider-native model; providerRef retains the measured OpenKit profile. Historical absence is unknown/null, without routing inference. The existing usage family and retained marker stay unchanged.

## Canonical Structured Values And Digests

`canonicalJsonText` is the browser-safe structured-value encoder under [Digest Stability](legacy:docs/specs/20260703-schema_evolution_record_envelope.md#canonical-structured-values-and-exact-bytes). It emits recursive UTF-16 member order directly, preserves arrays and strings, omits undefined object members and refuses non-JSON input. `canonicalIdentifierName` shares that encoder and additionally refuses undefined object members, preserving complete identity tuples.

Node callers use `@openkit/protocol/digest`: `sha256CanonicalJson` hashes new structured values; `sha256Hex` hashes exact UTF-8 strings or bytes. Both return bare lowercase hex. The same Node-only entry owns `policyDigest`: the unchanged `sha256:`-tagged SHA-256 of `canonicalIdentifierName`, including its strict rejection of undefined object members. Caller-owned tags, separators, field selection and normalization stay explicit. The root export imports no Node crypto. Historical delivered bytes and native identities remain recorded facts; no read-time re-canonicalization or replacement proof is provided.

`compareCodeUnits` orders current projection strings by UTF-16 code units, without locale or normalization. Retained digest and ordered-history producers remain with their named owners until the coordinated #532 END correction; this comparator does not rewrite historical bytes or identities.

The current live wire identity is `0.7.0`. Release-coupled Core Client admission compares that exact identity through the existing metadata response before sending effects; retained format markers and historical record values are independent.

`isRecord` is a browser-safe non-null, non-array object guard for named-field access. It accepts class instances and does not replace schema, prototype, or authority validation.

`src/lifecycle-contract.ts` and `src/lifecycle-commit.ts` expose the v3.1 19-object, 50-state, 70-edge transition graph, the single module-map writer assignment per object, precondition gate validation, and the post-commit effect and original-key readback runner ([lifecycle contract](../../docs/core/lifecycle-contract.json), [module map](../../docs/core/module-map.json)).

Both lifecycle and object fact gates require version evidence. Initial writes prove row absence, revisions compare safe integers, and generations compare nonblank strings or safe integers without conversion. An unknown evidence kind fails with `missing_version_evidence`.

`@openkit/protocol/operations` (`src/operations.ts`) exports frozen, schema-free static operation metadata (`OPERATION_METADATA`, `NON_API_EXPOSURE_METADATA`, `VAULT_OPERATION_IDS`) and its descriptor types with zero runtime imports so Policy and Vault native consumers never import `@openkit/app-api-schemas` at runtime; `@openkit/app-api-schemas` composes exposure from this entry and verifies exact load-time parity against live operation tables.

`@openkit/protocol/retained` (`src/retained.ts`) exports the closed set of retained record, reader, and storage-worker-parsed command codecs shared by NanoCore storage workers and App schema composition (`models/workspace-sync.ts`, `models/runtime-evidence.ts`, `models/workspace-membership.ts`, `models/access-scope.ts`, `models/review-records.ts`, `models/knowledge-records.ts`, `models/goal-records.ts`, `models/light-app-records.ts`, `models/execution-records.ts`) without evaluating live App API operation tables or inflating the root protocol entry.
