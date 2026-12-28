---
status: Accepted
id: single_http_openapi_connector
date: "2026-12-28"
level: L2
decider: engineer
ruling: SUP-NO-VENDOR-IN-CORE-1228, ENG-CLEAN-MIGRATION-020-1228
discussion: "Single generic HTTP-OpenAPI connector mechanism and retired settings cleanup"
supersedes: "connector_catalog, action_http"
---

# Keep HTTP-OpenAPI as the single Core connector kind

## Question

Should Core keep a custom signed HTTP connector kind alongside the generic `http-openapi` connector mechanism, or enforce a single generic connector format and refuse stored entries of the removed kind?

## Options

Keeping a second vendor-specific connector kind in Core adds dual-kind branches across schema validation, catalog selection, Gateway transport, Vault grants, Audit links, and Web administration, and couples Core to one external protocol. Translating or silently converting removed entries would invent an unreviewed migration path for data that does not exist on live servers. Removing the custom kind and failing closed on any stored entry of that kind leaves one generic mechanism while external custom protocols live outside Core as hosted MCP servers.

## Criteria

Engineering Doctrine D-P4, D-P5, D-P6, and D-P15 require generic Core mechanisms with one owner per boundary, no compatibility shims over retired first-party contracts, and fail-closed refusal on unsupported stored authority records.

## Choice

Core keeps `http-openapi` as its sole connector kind, with its stored form, digests, capability targets, and runtime behavior unchanged. The removed `http` connector kind, its custom adapter, its dual-key grant path, and dual-kind dispatch wrappers are deleted. Any stored catalog document or Supply revision containing the removed `http` kind fails closed with an error naming the offending entry ID and mutating nothing. Retired local-process MCP schema/storage leftovers and the dead private-host network grant carry-over reader are removed in the same cleanup.

## Premises

1. No live server stores a connector entry of the removed `http` kind (verified prior to retirement), so no migration or legacy reader is needed.
2. External systems that require custom signing, handshakes, or non-JSON protocols connect through a hosted MCP server rather than custom code inside Core.
3. All durable transport controls from the deleted custom adapter (redirect refusal, bounded response bytes, encoded secret-echo refusal, Workspace scope enforcement, single-use call enforcement, cancellation, and redacted diagnostic logging) are enforced on the `http-openapi` path.

## Effects

- `packages/config-schema/src/action-declaration.ts`, `resource-catalog.ts`, and `config-kinds.ts`: remove the `http` declaration and connection schemas and dual-kind type guards; keep `http-openapi` shapes and digests identical; refuse stored catalogs containing the removed `http` kind while naming the entry ID.
- `packages/app-api-schemas/src/{action-operations,connector-operations,pending-request,resource-catalog,server-mcp-operations}.ts`: remove the legacy connector target/output branches and retired `stdio` MCP projection fields (`inactive` and `stdio` transport kinds).
- `apps/nanocore/src/`: delete `catalog/action-http.ts` and legacy connector branches across catalog compilation, review, selection, Gateway execution, Vault grant verification/claims (`connectorDigestVerified` bypass removed while keeping `A-VLT-33` destination checks), Supply SQLite schema/copies, and the dead private-host carry-over helper in `config/runtime-config-files.ts`.
- `apps/web/src/screens/`: remove dual-kind connector guards and retired `stdio` inactive rendering branches.

## Reasoning

With one generic `http-openapi` connector kind in Core, adding a new outside system requires a reviewed declaration or an external hosted MCP server, never a Core code change. Failing closed with the entry ID prevents silent widening or partial loads if an obsolete catalog artifact is ever presented.
