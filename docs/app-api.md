---
status: Accepted
date: 2026-05-31
updated: 2026-07-29
---
# App API

This guide answers one cross-cutting question: where does an App API contract live, and what may the App API layer decide for itself.

This is a reference document (root `AGENTS.md` section DM). It owns no contract: not a payload shape, route behavior, or generated artifact. Where this guide disagrees with an owner linked below, the owner wins and this document is the defect.

The premises about the scope of this layer, with their basis and revisit conditions, are in the archived M1 judgments at `legacy:docs/decisions/20261205-rules_root_and_role_rows.md#app-api-judgments`. No payload, route, client, gateway, workflow, compatibility, security, or process rule is authoritative here.

## Does Not Own

This guide does not own the semantic contracts, executable route facts, package schemas, clients, generated artifacts, consumer behavior, or change workflow linked below. The index exists only for discovery and is not a route inventory, payload contract, or statement of current implementation completeness.

## Owner And Generated Projection Index

- Stable concepts and protocol or communication semantics: `docs/core/core-concepts.md`, `docs/core/protocol.md`, `docs/core/communication.md`
- Structured contracts and exact behavioral data: `docs/core/*.json`, the schema and protocol packages, contract tests, and Stories under `tests/stories/`
- App API payload schemas: `packages/app-api-schemas/README.md`
- NanoCore route registrations and behavior: `apps/nanocore/README.md`
- Generated OpenAPI ownership and artifact workflow: `legacy:docs/specs/20260704-app_api_openapi_projection.md`, `apps/nanocore/openapi/README.md`
- Typed Core Client projection: `packages/core-client/README.md`
- Web consumer: `apps/web/README.md`
- Change execution evidence: evidence outside the repository, except append-only `docs/audits/` records and reviewed `release-notes/<tag>.md` inputs
- Accepted channel design: [Remote MCP Interface](legacy:docs/specs/20261002-remote_mcp_interface.md) owns the user-facing agent endpoint over the same operations, not an App API consumer; [Agent Operator Skill](legacy:docs/specs/20260910-agent_operator_skill.md) owns the retained bundled administrator CLI as the administrator channel.

## Receiving Contract Owners

- `docs/core/architecture.md`
- `docs/core/core-concepts.md`
- `docs/core/protocol.md`
- `docs/core/communication.md`
- `docs/core/contract-evolution.md`
- `docs/core/work-model.md`
- `docs/core/agent-supply.md`
- `docs/core/mediation.md`
- `docs/core/identity.md`
- `docs/core/policy.md`
- `docs/core/knowledge.md`
- `docs/core/vault.md`
- `legacy:docs/specs/20260526-llm_gateway_responses_api.md`
- `legacy:docs/specs/20260528-core_client_boundary.md`
- `legacy:docs/specs/20260531-human_attention_intervention_model.md`
- `legacy:docs/specs/20260628-nanocore_config_identity_contract.md`
- `legacy:docs/specs/20260708-pi_ai_unified_llm_backend.md#provider-adoption-rules`
- `legacy:docs/specs/20260708-pi_ai_unified_llm_backend.md`
- `legacy:docs/specs/20260703-policy_enforcement_mapping.md`
- `legacy:docs/specs/20260703-storage_layout_record_ownership.md`
- `legacy:docs/specs/20260703-vault_secret_injection.md`
- `legacy:docs/specs/20260703-worker_agent_capability.md`
- `legacy:docs/specs/20260704-app_api_openapi_projection.md`
- `legacy:docs/specs/20260703-audit_usage_evidence_records.md#capability-usage`
- `legacy:docs/specs/20260704-chat_mode_assistant.md`
- `legacy:docs/specs/20261002-goal.md`
- `legacy:docs/specs/20260704-knowledge_manager_internal_agent_runtime.md`
- `legacy:docs/specs/20260704-nanocore_bootstrap_readiness.md`
- `legacy:docs/specs/20260704-remote_auth_credential_bootstrap.md`
- `legacy:docs/specs/20260704-session_static_workspace_materialization.md`
- `legacy:docs/specs/20260704-task_mode_worker_delegation.md`
- `legacy:docs/specs/20260704-vault_backend_implementation.md`
- `legacy:docs/specs/20260704-worker_mcp_tool_supply.md`
- `legacy:docs/specs/20260704-workflow_coordinator_internal_agent.md`
- `legacy:docs/specs/20260704-workspace_backup_export_import.md`
- `legacy:docs/specs/20260704-workspace_data_source_catalog.md`
- `legacy:docs/specs/20260715-multi_user_workspace_system.md#personal-workspace`
- `legacy:docs/specs/20261002-remote_mcp_interface.md`
- `legacy:docs/specs/20260713-work_resource_interaction_model.md`
- `legacy:docs/specs/20260715-multi_user_workspace_system.md`
- `legacy:docs/specs/20260721-provider_subscription_accounts.md`

## Known Debt

### Source, Package, And Slice Generation Debt

The Owner And Generated Projection Index is a hand-written projection of facts that live in document headers, package guides, schemas, route registrations, and generated artifacts. Owner: the Generated family in root `AGENTS.md` section DM, with those linked sources remaining authoritative. Activation: when a generator slice is authorized, generate the derivable owner and executable-surface links with a `--check` drift gate rather than restoring route, package, or feature inventories here.
