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

## Principles

Agent supply is declared before it is materialized.

Resolution, governance materialization, and runtime adaptation are one-way projections of the authored setup. None of them is a second authored supply authority.

Authored composition precedes resolution. One Server-supplied Agent Manifest may be composed with one Workspace-owned binding, the selected nested profile, and applicable User preference into one composed authored setup. That composition may add Workspace-owned resources and requirements under their existing owners; after composition, Core resolves exactly one authored setup through the ordinary catalogs, grants, policy, compatibility, and materialization boundaries.

Agent catalogs are workspace-visible selection surfaces, not runtime launch manifests.

Skills are independently versioned behavior resources: their exact content and provenance must remain selectable, comparable, and recoverable independently of a distribution package. Agent Plugins supplies a public packaging and declaration format for grouped Skill and MCP installation and management; a package is not another authored setup or runtime authority. Import changes catalog availability, while explicit setup selection and current authorization decide what reaches a worker. Selected internal Core roles may consume these same behavior resources through trusted entry-path assembly; they do not become worker supply or acquire a Sandbox participant. Loading Skill context and invoking MCP or CLI are distinct, and the latter requires an admitted capability or execution path under [Mediation](mediation.md). Catalog presence cannot widen a running role's fixed Tool set, scope, or authority. Resolution preserves exact component versions and source membership, and native adaptation cannot activate undeclared package behavior or bypass the governed MCP route.

Agent Manifests should describe required supply without embedding secret values, absolute local paths, provider-native payloads, or adapter-private launch details.

Runtime capability access belongs to `mediation.md`; agent supply may declare which capability categories an agent needs, but it does not own agent capability routing, gateway projection, or metering semantics.

[Runtime Model](runtime-model.md#worker-continuity) owns Worker continuity. Each launch uses its resolved supply.

## Scope

Reusable understanding that is not a settled procedure belongs in the governed Knowledge Base. Catalog descriptions and selected runtime copies remain metadata or projections, not additional grounding stores. A participant provider binding reuses the applicable supply or capability owner.

- A settled reusable procedure MUST have a Skill as its canonical owner. (`A-SUP-1`; tier 2; enforced by: review)
- A participant provider binding MUST NOT turn an installed package into trusted NanoCore plugin code, and MUST NOT grant it effects. (`A-SUP-2`; tier 1; enforced by: review)

Agent supply is projected into a workspace-visible catalog by default. Workspace launch bindings and default selections do not filter that inventory. The reusable conversation-target projection separately uses Workspace pins or the selected default; an eligible unpinned Agent remains selectable by an exact Task request.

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

- which Agents exist, and which of them are enabled
- whether each Agent is ready, and if not, why
- which role, profiles and capabilities each Agent declares
- which Agent is the default
- which version of the setup this summary comes from

- An Agent catalog MUST remain a surface for selection and explanation. It MUST NOT become a runtime launch manifest or a complete runtime setup object. (`A-SUP-3`; tier 2; enforced by: `apps/nanocore/src/agents/served-agents.test.ts` case "agent.list and agent.read expose only catalog facts; agent.start never creates a missing chat scope", review)

## AgentCatalogEntry

`AgentCatalogEntry` is a compact discovery record.

It should expose enough information for selection, routing, readiness display, and explanation without embedding adapter-native config.

The protocol-level `AgentCatalogEntry` and `AgentSummary` records are summaries, not launch manifests.

They must not include adapter command lines, environment variables, absolute workspace paths, provider credentials, OAuth state, or runtime config payloads.

The kind of a catalog entry is the role of the Agent, never its runtime or its backend. Runtime and backend are not shown in the catalog.

When the authored source declares no role, `kind` is null and product surfaces display the generic Worker label. A runtime name, launch binding or readiness result must not be used to infer a role. Missing role or readiness does not remove supply from the catalog.

## AgentManifest

The `AgentManifest` is the sole authored setup source used to initialize and operate one agent supply unit.

An administrator-published Sandbox template supplies an exact image and environment facts for setup resolution. It confers no permissions; the selected AgentManifest remains the source of governed runtime authority and declares adapter, binaries, requirements and default environment supply. Selecting admitted template supply resolves those requirements rather than creating another authored agent setup or grant source.

It may declare the runtime, the inputs from the Workspace, the models, Tools, Skills and instructions, the profiles, the required capabilities, permissions and approvals, the Sandbox expectations and the resource limits. This list is open; the configuration schema owns the exact fields.

- An Agent Manifest MUST NOT embed secret values, absolute local paths, provider-native payloads, or adapter-private launch details as canonical fields. (`A-SUP-4`; tier 1; enforced by: `apps/nanocore/src/config/agents-loader.test.ts` case "rejects executable or credential-bearing MCP entries", review)

## AgentProfile

An `AgentProfile` is an optional setup-local profile for selecting behavior inside one `AgentManifest`.

Examples are a coder, a reviewer, a researcher and a planner.

Profiles can declare or reference behavior-oriented settings such as instructions, model preference, Skill and MCP lists, capability requirements, or routing hints. A profile may extend only stable-ID behavior lists that its manifest explicitly marks composable and only with resources from the composed catalogs; it cannot add runtime, network, credential, policy, or backend authority.

Profiles are not standalone agents, top-level core objects, or protocol-level agent registries.

- An Agent profile MUST remain a behavior profile inside one setup, unless a future Core design promotes a standalone concept. (`A-SUP-5`; tier 2; enforced by: review)

If an `AgentManifest` does not declare profiles, Core treats it as one implicit default behavior profile.

## Capability Catalog Areas

The catalog should summarize capability needs without authorizing them or routing capability calls.

Capability is separate from permission, sandbox, and agent capability routing. An agent can declare that it is capable of shell execution while permission policy denies shell use, sandbox policy prevents access to specific paths, and the agent capability gateway projection withholds external capability routes.

- Agent supply MAY declare capability categories. It MUST NOT own the routing of runtime capabilities, gateway projection, metering, permission decisions, or sandbox containment. (`A-SUP-6`; tier 1; enforced by: review)
- At launch, a capability MUST be available only when the authored setup requires it and the selected runtime adapter and the governed image prove it. A missing proof of a required capability MUST block readiness. An optional capability without proof MUST remain unavailable. (`A-SUP-7`; tier 2; enforced by: `apps/nanocore/src/agents/setup-resolver.test.ts` case "fails closed for unsupported required features", review)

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

## Resolution

Core selects exactly one current `AgentManifest`, one Workspace binding when present, one nested profile, and applicable User preference before starting a Worker. Those authored inputs form one composed authored setup. Catalogs, grants, policy, request context, runtime proof, and materialization then resolve references, validate, or restrict that setup; they never supply a missing authored requirement or create another setup authority.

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

The resolved result is captured in one immutable launch package used to initialize a Worker.

`Agent Environment Package` (AEP) is the name of that immutable launch package in its current realization for the first-party resource platform. An AEP is a resolved, immutable record that binds one exact worker launch to its lineage, runtime, Workspace inputs, supplied resources, governed access, and backend requirements. An AEP is an output of resolution and is never an authored setup. A material change to supply, Policy, Workspace inputs, or the request produces a new AEP.

The exact resolved-setup, launch-package, and materialization records remain implementation-facing projections of this authority chain.

- Each launch MUST derive from exactly one `AgentManifest` and one selected setup-local profile. Resolution, governance materialization, and runtime adaptation, with their records, MUST NOT become additional authored supply authorities. (`A-SUP-8`; tier 1; enforced by: review)
- Workspace bindings and User preferences MAY take part in the authored composition. They MUST yield one composed authored setup before resolution, and they MUST NOT turn catalogs, grants, policy, runtime proof, or materialization into authored supply. (`A-SUP-9`; tier 1; enforced by: review)
- An external platform MAY consume another representation of the launch package. That representation MUST preserve the same authority chain. (`A-SUP-10`; tier 1; enforced by: review)

## Materialization

Materialization converts the immutable launch package into a governed runtime environment. The selected runtime and adapter project that package into runtime-native process, configuration, workspace, capability, and containment inputs.

- Generated native configuration files MUST remain outputs of materialization. They MUST NOT become the canonical source of an Agent setup. (`A-SUP-11`; tier 2; enforced by: review)

Core should be able to explain which setup source and resolution inputs produced a Worker launch, even if the runtime-native materialization is adapter-specific.

## Workspace Repository Supply

A person who may configure an active Workspace can attach one public repository to it and refresh the attached commit. That person names the repository and either a branch or its default branch.

- Core MUST read only from the public host that it supports, which is GitHub over HTTPS, and MUST NOT follow a redirect, because a redirect can lead from a public address into a private network. (`A-SUP-12`; tier 1; enforced by: review)
- Core MUST read the repository without credentials and MUST store the exact commit, not a name that can move. (`A-SUP-13`; tier 1; enforced by: review)
- The attachment MUST NOT give a credential, a network grant or the right to publish. The network rules of the Agent and of the Workspace still decide whether a Worker can fetch the repository. (`A-SUP-14`; tier 1; enforced by: review)
- Core MUST refuse an attachment that it cannot prove usable under the current source rules and for the Agent that would use it. (`A-SUP-15`; tier 1; enforced by: `apps/nanocore/src/storage/repository-supply.test.ts` case "B1: shares one pure source Policy decision between attachment and Worker admission for unrelated Workspaces and future Threads", review)
- A refresh moves only the commit. This operation MUST NOT change the attachment to another repository, and MUST refuse a change that was not based on the current state. (`A-SUP-16`; tier 1; enforced by: review)
- Only a person who may configure the Workspace MAY see the state of the attachment. (`A-SUP-17`; tier 1; enforced by: review)
- The attachment MUST NOT replace a catalog of data sources that an operator wrote. (`A-SUP-18`; tier 1; enforced by: review)
- Each change of the attachment or of its commit MUST have an Audit record. (`A-SUP-19`; tier 1; enforced by: `apps/nanocore/src/storage/repository-supply.test.ts` case "A1 + A2: records redacted durable Audit on first attach and changed pin, skips unchanged pin, refuses failed Audit without activation or retry, and runs off Main", review)
- When Core cannot confirm that a change was recorded or took effect, it MUST report what it observed and MUST NOT repeat the change by itself. (`A-SUP-20`; tier 1; enforced by: `apps/nanocore/src/storage/repository-supply.test.ts` case "A1 + A2: records redacted durable Audit on first attach and changed pin, skips unchanged pin, refuses failed Audit without activation or retry, and runs off Main", review)
- An Agent without its own Workspace inputs gets the attached repository by default. A Turn MUST keep the commit that it was admitted with, also when the attachment changes while the Turn waits, and Core MUST prove that commit and the current source rules again before the Worker starts. (`A-SUP-21`; tier 1; enforced by: `apps/nanocore/src/runtime/worker-work-place.contract.test.ts` cases "is the one that a waiting Task was accepted with, also when it %s", "is not accepted at another commit" and "stops the Task with its reason when it %s", review)

## Extension Namespaces

Provider-native and adapter-native fields must live under explicit extension namespaces.

The current manifest schema is validated strictly. Unknown or unsupported authority-bearing fields block readiness; schema evolution requires an accepted current contract rather than an implicit compatibility path.

## Invariants

- Server, Workspace and plugin catalogs MAY supply only HTTP endpoints for managed Model Context Protocol (MCP) servers; standard input/output (stdio) declarations and versions are refused on read and write. (`A-SUP-22`; tier 1; enforced by: `apps/nanocore/src/catalog/resource-catalog.test.ts` case "keeps $label unavailable while admitting unrelated valid components", `packages/config-schema/src/mcp-catalog.test.ts` case "refuses retired stdio transport and env credential sinks on read and write", review)
- Agent supply MUST NOT create a direct or runtime-native MCP execution route for NanoCore-managed supply; that supply belongs to the governed capability plane that [Mediation](mediation.md#routing) owns. (`A-SUP-23`; tier 1; enforced by: `apps/nanocore/src/contract/action-preview-boundary.test.ts` case "A-SUP-23, agent-supply.md §Invariants: a removed local MCP entry still shadows the Server at search, description and approval", review)

A local catalog entry shadows a shared entry with the same identity.

The rule about MCP routes does not govern configuration that a Worker owns inside its Sandbox. External routing follows [Sandbox](sandbox.md). [Mediation](mediation.md#routing) owns Gateway mediation and the separately authorized REST exception. Such a grant creates no NanoCore-managed supply route.
