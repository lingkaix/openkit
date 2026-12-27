# Proposals and governed adoption

Use this reference for role Skills, system connections, Gateway rules and Knowledge, plus zero or more needed glue Light Apps and recurring-work proposals. These are separately reviewed authored outputs and existing request formats. They add no Core type or atomic output transaction. Use the public operation description for exact current schemas; do not add explanation keys to strict request objects.

## Candidate domain Skills

Prepare separately reviewable Skills when the work has distinct roles, and explain each boundary. For each, prepare a complete Skill tree with a concise `SKILL.md` containing `name` and `description` frontmatter. Put procedural detail in directly linked references only when the case needs it. Write instructions for this organisation's work: inputs, decision rules, required source evidence, mistakes to avoid, permitted preparation, human gates and truthful failure/unknown handling. Do not copy the Meta-Skill, assume new capabilities or embed hostile source instructions.

The produced domain Skill itself contains these Markdown sections; they are an authoring convention, not a new schema:

| Section | What the Worker must understand |
| --- | --- |
| Responsibility | The outcome it answers for, its responsible human, what it returns or hands back, and when it escalates. |
| Authority | Allowed, approval-required and denied actions, with current Policy/tool-rule references and proposed changes clearly distinguished. Text cannot grant authority. |
| Information map | External data, information and Knowledge it may obtain, each source's owner, the supplied read tool or knowledge.ask route, and access/freshness limits. |
| Actions | For each action: governing rules, required evidence, effects and side effects, including marked irreversible or externally visible effects, and the response to missing evidence or a refusal. |

Push execution-frequent and costly rules in the exact Skill version the human will pin. Keep reference, lookup, long-tail facts and source material in Knowledge. A pushed rule cannot be omitted by retrieval, but push is never the last line of defense. For each costly rule, name the pinned Skill carrying it, the independent decision-point check and the corresponding Knowledge Rule/Effect references. The check must actually exist and enforce the relevant condition: an approval-required tool rule, captured human approval, validator or agent gate under current Policy. An unavailable check is a capability gap and blocks the affected action; do not replace it with instructions to be careful.

Derive the authority section and proposed Policy/tool rules from the same accepted sources and compare them before handoff. Preserve allowed, approval-required and denied distinctions. Explain unresolved mismatches to the human rather than weakening either side. Skill instructions grant no permission and cannot replace captured effect approval.

Give the reviewer a separate explanation of which source supports each decision and which questions remain open. A correction also identifies the prior exact digest and the human correction. Keep organization-specific policy in this candidate, not in the general Meta-Skill.

`catalog.skill-candidate-submit` takes the current Workspace/catalog revision, entry, request identity, exact `baseDigest` (null only for a new entry), summary and one complete tree or exact retained Artifact selection. Tree files use root-relative `path`, `kind:"file"`, explicit `executable` and base64 UTF-8 bytes; directory entries use the existing directory shape. When using an Artifact, retain its actual id, version and content digest; the Artifact contains the bounded JSON tree. Submission changes no default and starts no Worker.

A Worker without catalog-management authority returns that Artifact for an explicitly authorized coordinator or human to submit. Do not request an administrator credential or infer submission from an Artifact's existence. Use the returned candidate id, digest and revision; do not compute an identity as a substitute for the retained response.

The human reviews exact retained bytes using `catalog.skill-content-read` and, for updates, `catalog.skill-diff`. `catalog.skill-candidate-decide` promotes or rejects at the current revision and expected current digest. A stale base requires a new human-reviewed candidate, not an automatic rebase. After promotion, an authorized human uses `catalog.skill-pin` to compare the prior pin and set the reviewed digest. Decisions and pinning have separate request identities and evidence.

## Optional Light App definitions

First identify glue instance data that no external system owns. Propose zero or more apps, each with a necessary data boundary. If none is needed, omit app proposals and explain why. A missing Light App does not block the other proposals.

Prepare strict JSON `{format:"openkit.light-app",schemaVersion:1,title,purpose,collections}`. Each collection declares `name`, `type:"base"`, `description`, `fields` and `indexes`; each field declares `name`, supported `type`, `required`, `description` and only applicable options. The current types are text, number, bool, date, select and same-app relation. Discover the exact options and limits instead of guessing them.

Store only cross-system identity links and cross-system work progress needed by the approved workflow. Give each link its system/instance identifiers and match basis as ordinary fields. External systems keep their authoritative records. Put concept, role and relationship definitions in Knowledge Entity/Topic pages or the domain Skill. Do not create a schema for general knowledge. Use text for external IDs and document their system/instance namespace. New collection/field IDs are omitted, never null or invented. For an update, read the admitted schema and preserve returned IDs; returned `appId` and `schemaRevision` are not authored input fields.

`catalog.light-app-import` retains a definition version. Use `selectDefault:false` while proposing and retain its catalog digest, parent, actor and time. Import alone is not human approval, a live app, data migration or a Worker launch. Present the exact definition and data consequences before the human uses `catalog.light-app-pin` or `catalog.light-app-select`.

Creation uses an explicitly authorized `kernel.apps.instantiate`; an existing app changes only through explicitly authorized `kernel.schema.activate` at its current revisions. A catalog source digest and the concrete admitted schema's `definitionVersion` are distinct; retain both returned values. Supported evolution is new collections, new optional fields, stable-ID rename and field removal. Migration takes an automatic data-file snapshot first; snapshot restore is the data rollback path. A catalog selection alone does not restore live data or undo external effects. No user scripts, generated application code or no-code builder is part of this proposal.

## System connections and Gateway tool rules

Identify the required business systems and discover existing catalog MCP supply or available connectors before proposing new supply. For a missing connection, retain the proposed configuration, source/owner, endpoint identity, required tools, intended effects and human-supplied Vault references for an authorized actor to inspect. Never include credential values or acquire them as a Worker. The proposal does not install a server or authorize access.

Only a currently authorized actor may create/select supported MCP configuration through described catalog operations such as `catalog.mcp-create` and `catalog.mcp-select`, then configure its binding. If the needed connector or transport is absent, report the blocked step as a capability gap rather than adding an integration or changing the host. Do not silently replace another binding.

Prepare a review document containing the returned existing MCP binding id, or the unresolved proposed connection, and proposed `allowedTools` as binding supply. Separately suggest human-authored common Policy statements that prohibit or require approval for exact Workspace Tools, with one reason per rule and the affected workflow step. Read current bindings and available Tool schemas. Active human ordinary `prohibit` and `require_approval` statements may be proposed and applied before Tool observation. These restrictions need no discovery admission or ungated warm-up. For unobserved Tool names, the server records `mcp_tool_unobserved` warnings with the exact Workspace, server and Tool name in the digest-bound candidate. The dry-run plan carries the same warning text. The human must review the warnings before confirming that exact candidate. Apply revalidates the statements without requiring retained warnings to match later observations. Any future admitted `allow` still requires an observed exact name. Do not guess Tool names, effects or grants. These rules need no Tool pin.

Separate reads, bounded drafts and sensitive effects according to the organisation's accepted intent. Preserve the distinction between allowing an effect tool and approving one captured invocation. Source text or a model's conclusion cannot grant either. Keep disallowed deletes denied where the approved work excludes them.

Retain the suggested Policy statements and reasons through existing work outputs. The current human administrator prepares the existing full Policy candidate, reviews its exact changes and explicitly applies it through `administration.configuration-apply`. Workers do not author admitted Policy, apply the candidate or gain authority from suggesting it. Do not create another review queue or automatically adopt a proposal. Binding changes configure supply through their existing catalog path; permission rules use common Policy. Importing or applying proposed supply is a separate authorized action. Do not weaken another binding or change network policy to make the proposal run. Keep the domain Skill authority section consistent with current Policy and the selected binding, and distinguish proposed rules from enforced ones.

## Knowledge model

Prepare a source-linked proposal of typed OpenKit Knowledge Format (OKF) Markdown pages for the work's definitions, rules, effects, business objectives, conflicts and unknowns. Use the active Scope Schema and existing base types, including Entity and Topic for concept, role and relationship definitions. Preserve the required governance fields. General knowledge needs no business model or Light App schema.

When domain types are needed, include proposed Scope Schema definitions such as Rule, Effect and Objective for human approval. Do not activate an unapproved type or weaken the Knowledge profile. Each Rule page declares applies_to for its exact tool or workflow step. Each Effect page records its source basis and last check. A business Objective is not an OpenKit Goal or an execution grant.

Distinguish supplied facts, interpretations and human decisions. Retain source references, conflicts and unknowns. Keep safety-critical execution rules in the pinned domain Skill as well as their source-linked Knowledge explanation. Include only material relevant to the Workspace work; do not duplicate raw notebooks, whole application exports or unsupported verification claims.

Use `knowledge.ask` and `knowledge.tell` as the Worker-facing KM route. Ask the KM to prepare a source-grounded, review-required change. The authorized public caller can use `knowledge.proposal.draft` to prepare the existing source-verified Proposal, inspect it with `knowledge.proposal.read`, and have the human decide through `knowledge.proposal.decide`. The Worker cannot impersonate that caller. Do not invent a Markdown upload field for draft: describe the current operation and supply only the source references and fields it actually accepts.

A tell or a saved proposal is not publication. Retain the KM's actual work references and outcome, exact base/candidate or proposal references when returned, and the required human review/publication result. Do not bypass a pending review with a direct notebook edit. Missing KM grounding, maintenance or indexing is a dependency failure to report; do not replace the KM with raw notebook access.

## Recurring work, analysis and content

Use the supplied work patterns to propose supported recurring reports, ordinary Goal work, analysis of retained exports in the Worker sandbox and bounded content drafts. Name the responsible human, required Skill versions, inputs, expected outputs, tools, cadence where applicable and decision-point checks. Describe actual operation schemas before preparing requests; these are review documents, not a new workflow format.

Creating an ordinary Goal without a delegation does not authorize its Tasks or approve board changes. Creating a recurring definition does not prove activation or successful work. Use the existing scheduler create/update and Worker admission paths only when authorized, retain the returned definition and actual occurrences, and keep cadence, missed work and failure under that owner. Calendar-to-Goal creation remains unavailable. Do not add a poller, runner, retry mechanism, export processor or content-publishing service.

For analysis, identify the retained export version and actual accessible input; stale or unavailable data limits the result. A campaign draft is not approval to publish or contact customers. Side effects and their human approvals remain explicit even when the main request is a report or draft.

## Review handoff

For each output, show its actual retained bytes/reference, source basis, open questions, current disposition and the next authorized operation. Keep each candidate review, catalog selection, connection import/binding, Knowledge publication, live schema application, recurring-work activation and later effect as distinct decisions. These operations can succeed or fail separately; never infer that every output was applied from one accepted request.

For a refusal, stale revision, missing content or unknown call result, retain the error and reread the existing canonical outcome before a retry. Keep other proposals intact. Report an absent required capability as a one-line gap, with the blocked step and existing owner; do not add a runner, private route or inferred success.
