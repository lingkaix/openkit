---
status: Accepted
---
# Agent Supply

This document defines OpenKit agent supply semantics.

This document owns how OpenKit declares, discovers, resolves, explains, and prepares agent supply for Core scheduling.

This document does not own runtime continuity, capability-call routing, permission decisions, sandbox containment, complete config fields, native adapter config files, launch arguments, database tables, UI endpoints, or provider payloads.

It covers agent catalogs, Agent Manifests, profiles, capability summaries, readiness, and additive manifest evolution.

## Purpose

OpenKit needs a stable way to describe what agents are available in a workspace, what supply they require, and how Core can initialize them.

The agent catalog is the discovery layer. One selected `AgentManifest` plus one selected nested profile is the authored runtime setup input. Core alone resolves that input into a policy-checked setup and one immutable launch package; a governance backend materializes the package, and a worker-side adapter produces runtime-native launch details.

The supply model must stay open-ended because OpenKit will add agent fields over time for model routing, runtime selection, workspace inputs, MCP and skills, knowledge/context injection, vault references, sandbox policy, observability, and deployment modes.

## Principles

Agent supply is declared before it is materialized.

Resolution, governance materialization, and runtime adaptation are one-way projections of the authored setup. None of them is a second authored supply authority.

Authored composition precedes resolution. One Server-supplied Agent Manifest may be composed with one Workspace-owned binding, the selected nested profile, and applicable User preference into one composed authored setup. That composition may add Workspace-owned resources and requirements under their existing owners; after composition, Core resolves exactly one authored setup through the ordinary catalogs, grants, policy, compatibility, and materialization boundaries.

Agent catalogs are workspace-visible selection surfaces, not runtime launch manifests.

Skills are independently versioned behavior resources: their exact content and provenance must remain selectable, comparable, and recoverable independently of a distribution package. Agent Plugins supplies a public packaging and declaration format for grouped Skill and MCP installation and management; a package is not another authored setup or runtime authority. Import changes catalog availability, while explicit setup selection and current authorization decide what reaches a worker. Selected internal Core roles may consume these same behavior resources through trusted entry-path assembly; they do not become worker supply or acquire an AgentSession. Loading Skill context and invoking MCP or CLI are distinct, and the latter requires an admitted capability or execution path under [Mediation](mediation.md). Catalog presence cannot widen a running role's fixed Tool set, scope, or authority. Resolution preserves exact component versions and source membership, and native adaptation cannot activate undeclared package behavior or bypass the governed MCP route.

Agent Manifests should describe required supply without embedding secret values, absolute local paths, provider-native payloads, or adapter-private launch details.

Runtime capability access belongs to `mediation.md`; agent supply may declare which capability categories an agent needs, but it does not own agent capability routing, gateway projection, or metering semantics.

AgentSessions materialize resolved supply into live or resumable runtime continuity; agent supply does not own session lifecycle.

## Scope

Solidified reusable procedures MUST use Skills as their canonical owner; other reusable understanding belongs in the governed Knowledge Base. Catalog descriptions and selected runtime copies remain metadata or projections, not additional grounding stores. The [BWM support decision](legacy:docs/decisions/20261018-bwm_support_and_information_consolidation.md) records this consolidation. A participant provider binding reuses the applicable supply/capability owner and MUST NOT turn an installed package into trusted NanoCore plugin code or grant it effects.

Agent supply is projected into a workspace-visible catalog by default. Workspace launch bindings and default selections do not filter that inventory. The reusable conversation-target projection separately uses Workspace pins or the selected default; an eligible unpinned Agent remains selectable by an exact Task request. The [pinning ruling](legacy:docs/decisions/20261015-cleanup_pinning_and_delegated_apply_rulings.md) links its owning specification.

A workspace may include:

- built-in agents
- user-installed agents
- server-owned Agent Manifests projected into the workspace catalog
- workspace-local setup entries when a future policy allows them
- organization-provided agents
- remote or managed agents in future versions
- disabled or unavailable agents kept for current catalog visibility

Global, server-owned, or built-in Agent Manifest sources may exist, but a workspace-visible catalog is the effective selection surface Core uses for routing work.

## Catalog Model

The conceptual catalog relationship is:

```text
Workspace
  AgentCatalog
    AgentCatalogEntry
      AgentManifest
        AgentProfile[]
```

`AgentCatalog` is the workspace-visible inventory.

`AgentCatalogEntry` is one selectable supply record.

`AgentManifest` is the authored manifest selected by Core as the declarative setup document for one agent supply unit.

`AgentProfile` is an optional setup-local behavior profile.

## AgentCatalog

`AgentCatalog` lets Core and product surfaces discover and explain available agent supply.

The catalog should answer:

- what agents exist
- which agents are enabled
- which agents are ready, degraded, blocked, or disabled
- which declared role an agent has (planner, coder, researcher, reviewer, internal), or that no role is declared
- which profiles or modes are available
- which capability categories are declared
- which agent is the default for common routing cases
- which setup version or setup snapshot produced the current summary

The catalog is a selection surface, not a complete runtime setup object.

## AgentCatalogEntry

`AgentCatalogEntry` is a compact discovery record.

It should expose enough information for selection, routing, readiness display, and explanation without embedding adapter-native config.

The protocol-level `AgentCatalogEntry` and `AgentSummary` records are summaries, not launch manifests.

They must not include adapter command lines, environment variables, absolute workspace paths, provider credentials, OAuth state, or runtime config payloads.

Note that "agent kind" on the catalog entry (`AgentCatalogEntry.kind`) is an agent role enum, not a runtime placement or backend kind. Runtime placement and backend kind stay in implementation manifests and are intentionally not projected onto the product-visible catalog entry.

When the authored source declares no role, `kind` is null and product surfaces display the generic Worker label. A runtime name, launch binding or readiness result must not be used to infer a role. Missing role or readiness does not remove supply from the catalog. This nullable summary does not add an authored role field or a durable catalog entity; it is recomputed from current supply and does not survive independently of it. Existing explicitly known role values retain their meaning.

Typical entry areas include:

- stable agent ID
- display name and description
- setup reference and version
- agent kind or role (`AgentCatalogEntry.kind` = planner, coder, researcher, reviewer, internal, or null when not declared; this is the agent role, not a runtime kind)
- default profile or mode
- supported profiles or modes
- capability summary
- readiness summary
- sandbox summary
- permission summary
- resource summary
- status and diagnostics summary

These are catalog areas, not a closed field list.

## AgentManifest

The `AgentManifest` is the sole authored setup source used to initialize and operate one agent supply unit.

An administrator-published Sandbox template supplies an exact image and environment facts for setup resolution. It confers no permissions; the selected AgentManifest remains the source of governed runtime authority and declares adapter, binaries, requirements and default environment supply. Selecting admitted template supply resolves those requirements rather than creating another authored agent setup or grant source. [User-Selected Workspace-Shared Sandboxes](legacy:docs/decisions/20261008-user_selected_workspace_shared_sandboxes.md) records the distinction.

It may declare:

- identity and version
- runtime binding
- deployment options
- workspace input contract
- model and provider wiring
- MCP, tools, skills, and instruction supply
- setup-local profiles
- future knowledge references and injection hints
- reserved top-level Vault reference fields. Nested credential declarations and Workspace credential bindings already resolve. They are not these reserved fields.
- capability declarations
- permission and approval requirements
- sandbox expectations
- readiness requirements
- lifecycle hints
- resource limits
- observability declarations
- composition hints
- adapter extension namespaces

These are open catalog areas. This document intentionally does not enumerate all fields.

## AgentProfile

An `AgentProfile` is an optional setup-local profile for selecting behavior inside one `AgentManifest`.

Examples:

- default coder
- reviewer
- researcher
- planner
- browser operator
- test runner
- subagent
- handoff target
- tool-oriented agent

Profiles can declare or reference behavior-oriented settings such as instructions, model preference, Skill and MCP lists, capability requirements, or routing hints. A profile may extend only stable-ID behavior lists that its manifest explicitly marks composable and only with resources from the composed catalogs; it cannot add runtime, network, credential, policy, or backend authority.

Profiles are not standalone agents, top-level core objects, or protocol-level agent registries.

If an `AgentManifest` does not declare profiles, Core treats it as one implicit default behavior profile.

## Capability Catalog Areas

The catalog should summarize capability needs without authorizing them or routing capability calls.

Capability areas may include:

- LLM access
- MCP or tool access
- filesystem access
- shell access
- browser access
- network access
- knowledge read or write access
- vault reference use
- artifact production
- approval support
- interrupt support
- resume support
- long-running work support

Capability is separate from permission, sandbox, and agent capability routing. An agent can declare that it is capable of shell execution while permission policy denies shell use, sandbox policy prevents access to specific paths, and the agent capability gateway projection withholds external capability routes.

Launch-time capability availability is the intersection of authored requirements and proof supplied by the selected runtime adapter and governed image. Missing required proof blocks readiness, while optional unproven capability remains unavailable.

## Readiness

Readiness should not be a boolean.

Catalog and Agent Manifest resolution should support common readiness states:

```text
ready
degraded
blocked
disabled
unknown
```

These five states are the internal vocabulary used during Agent Manifest resolution. Product-visible protocol records project only a readiness and health summary under the protocol owner rather than adopting this internal enum.

Readiness should explain what was checked and what the user or system can do about failures.

Examples:

- runtime binary missing
- provider instance unresolved
- provider credential not granted
- MCP server unavailable
- workspace input missing
- sandbox backend unavailable
- adapter version incompatible
- setup schema version unsupported

## Resolution

Core selects exactly one current `AgentManifest`, one Workspace binding when present, one nested profile, and applicable User preference before starting an AgentSession. Those authored inputs form one composed authored setup. Catalogs, grants, policy, request context, runtime proof, and materialization then resolve references, validate, or restrict that setup; they never supply a missing authored requirement or create another setup authority.

Conceptual layers:

```text
one selected AgentManifest plus Workspace binding, nested profile, and User preference
  -> one composed authored setup
  -> catalog reference resolution
  -> policy, grant, compatibility, and runtime validation
  -> allowed request selection and restriction
  -> late-bound grants and context
  -> immutable launch package
```

The resolved result is captured in one immutable launch package used to initialize an AgentSession.

`Agent Environment Package` (AEP) is the name of that immutable launch package in its current realization for the first-party resource platform. An AEP is a resolved, immutable record that binds one exact worker launch to its lineage, runtime, Workspace inputs, supplied resources, governed access, and backend requirements. An AEP is an output of resolution and is never an authored setup. A material change to supply, Policy, Workspace inputs, or the request produces a new AEP. An external platform MAY consume another representation of the same launch package, and that representation MUST preserve the same authority chain. The [Core owners decision](legacy:docs/decisions/20261116-core_owners_for_vision_mechanisms.md) records why Core names this term.

The exact resolved-setup, launch-package, and materialization records remain implementation-facing projections. They must preserve this authority chain without becoming additional authored setup models.

## Materialization

Materialization converts the immutable launch package into a governed runtime environment. The selected runtime and adapter project that package into runtime-native process, configuration, workspace, capability, and containment inputs.

Generated native files are outputs, not the canonical agent setup source.

Core should be able to explain which setup source and resolution inputs produced an AgentSession, even if the runtime-native materialization is adapter-specific.

## Workspace Repository Supply

In this section, "catalog" means the Workspace data source catalog at `config/data-sources.jsonc` under the Workspace scope tree, whose other rules stay in the archived clause `legacy:docs/specs/20260704-workspace_data_source_catalog.md` (root `AGENTS.md` DM-8).

A person with current `workspace.configure` can attach one public GitHub repository in an Active Workspace and refresh its pin. The caller confirms the HTTPS repository and either a named branch or the repository's default branch. NanoCore reads that exact ref without credentials, follows no redirects, and uses only the resulting full commit as the immutable locator. No repository tree is read at attachment. Other hosts, tags, private repositories, and arbitrary Git revisions are outside this operation.

`workspace.repository-supply` owns this reviewed Workspace configuration change. Its compare-and-set revision is the existing catalog file revision, or null for an absent file. It admits an empty catalog or the single entry that it owns. The reserved `workspace-repository` row carries the `openkit.workspace-repository` extension with value 1. The public read projects only the bounded state of this entry to a caller with `workspace.configure`. An existing operator-authored catalog or an attempt to change the attached repository URL requires the operator configuration path. The operation uses the catalog file owner's validation, atomic save and redacted authority Audit. A changed public commit is an audited locator change. Audit can include the new public commit. Before saving an attachment, Core rejects source Policy it cannot prove for future Turns. Core also checks the generic Agent selected by User, Workspace or Server defaults. Without a default, Core requires one unambiguous generic Agent. The effective Agent and Workspace sandbox grants must admit HTTPS Git read on the repository for the Worker Git binary. The preflight recognizes the stock Git read rules, the corresponding repository-specific rules and a REST read-write grant. Only the exact saved catalog is eligible for scoped activation. A save whose Audit or activation cannot be confirmed reports the observed outcomes and requires inspection before resubmission. No automatic retry follows an uncertain outcome.

For Worker admission, an explicit Agent input keeps its existing selection. When a generic Agent has no authored Workspace inputs, the attached entry is its default remote worktree. Admission pins the complete catalog-entry digest in the existing remote root identity. Dispatch must prove the same entry digest, commit, and current source Policy before starting the Worker. A pin advanced while a Turn waits cannot replace its original input. The existing Worker network Policy still controls clone and fetch. Repository supply gives no credential, network grant, or publication authority. If later Policy blocks the attachment, an operator can remove the marked entry in Settings → Configuration and reload configuration. The user can then start new work without the repository.

This is ordinary Workspace configuration, with no Workspace state transition. Under the [lifecycle contract](lifecycle-contract.json), admission uses premise PM1 (Core serializes current authority, admission, and revocation) and protocol L0 (local persistence, blob pinning, and cross-database ordering). Closure and generations use Workspace transitions W4 (Active to Archiving), W5 (Archiving to Archived), W6 (Archived to Active), W7 (Archived to Restoring), and W8 (Archived to Deleted). Any subsequent Worker start remains under Turn transition T1 (Queued to Running) and protocol P2 (Sandbox and Volume lifecycle).

## Extension Namespaces

Provider-native and adapter-native fields must live under explicit extension namespaces.

The current manifest schema is validated strictly. Unknown or unsupported authority-bearing fields block readiness; schema evolution requires an accepted current contract rather than an implicit compatibility path.

## Invariants

- Agent catalogs MUST remain selection and explanation surfaces, not runtime launch manifests.
- Agent Manifests MUST NOT embed secret values, absolute local paths, provider-native payloads, or adapter-private launch details as canonical fields.
- Agent supply MAY declare capability categories, but it MUST NOT own runtime capability routing, gateway projection, metering, permission decisions, or sandbox containment.
- Agent profiles MUST remain setup-local behavior profiles unless a future core design promotes a standalone concept.
- Generated native config files MUST remain materialization outputs, not the canonical agent setup source.
- Each launch MUST derive from exactly one `AgentManifest` and one selected setup-local profile; resolution, governance materialization, and runtime adaptation MUST NOT become additional authored supply authorities.
- Workspace bindings and User preferences MAY participate in authored composition, but they MUST yield one composed authored setup before resolution and MUST NOT turn catalogs, grants, policy, runtime proof, or materialization into authored supply.
- Launch-time capability availability MUST be the intersection of authored requirements and selected runtime adapter and image proof; missing required proof MUST block readiness, and optional unproven capability MUST remain unavailable.
- Agent supply MUST NOT create a direct or runtime-native MCP execution route for NanoCore-managed supply; that supply belongs to the governed capability plane owned by `mediation.md`. This rule does not govern worker-owned in-Sandbox configuration. External routing follows [Sandbox](sandbox.md). [Mediation](mediation.md#routing) owns Gateway mediation and the separately authorized REST exception. Such a grant creates no NanoCore-managed supply route.

## Relationship To Other Docs

- `docs/core/core-concepts.md` owns canonical concept definitions.
- `docs/core/runtime-model.md` owns execution semantics.
- `docs/core/agent-session.md` owns runtime continuity.
- `docs/core/mediation.md` owns operation invocation, mediation points, runtime capability access, gateway projection, routing, capability-call `UsageRecord` production, and audit metadata.
- `docs/core/evidence.md` owns system-wide measurement policy, cross-producer aggregation, and cost projection.
- `docs/core/policy.md` owns authorization.
- `docs/core/sandbox.md` owns execution isolation.
- `docs/core/knowledge.md` owns reusable knowledge and context injection.
