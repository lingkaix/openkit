---
status: Accepted
---
# Deployment Model

This guide indexes where each deployment concern is owned. It owns no behavioral contract and no repository-operation decision. The premises about the deployment target and the initial sizing recommendation, with their basis and revisit conditions, are in the archived M1 judgments at `legacy:docs/decisions/20261205-rules_root_and_role_rows.md#deployment-judgments`; [Deployment Host Requirements](legacy:docs/specs/20260909-deployment_host_requirements.md) states the current recommendation.

## Does Not Own

This guide does not own any contract or implementation fact linked below. Core documents, specifications, code, configuration, and operator materials remain their owners. The index is non-exhaustive and exists only for discovery; where it disagrees with an owner, the owner wins and this document is the defect.

## Owner And Projection Index

- Deployment scope and semantic invariance: `docs/core/doctrine.md`, `docs/core/architecture.md`
- Core mode, startup, configuration, identity, authentication, and storage: `legacy:docs/specs/20260628-nanocore_config_identity_contract.md`, `legacy:docs/specs/20260704-nanocore_bootstrap_readiness.md`, `legacy:docs/specs/20260704-remote_auth_credential_bootstrap.md`, `legacy:docs/specs/20260703-storage_layout_record_ownership.md`
- Worker placement, scheduling scale, sandboxing, and session continuity: `legacy:docs/specs/20260703-durable_scheduler_design.md#scale-limits`, `docs/core/sandbox.md`, `docs/core/runtime-model.md`, `legacy:docs/specs/20260704-agent_session_continuity.md`, `legacy:docs/specs/20260802-nanohost_runtime_and_transport.md`
- Communication, worker control, workspace transfer, and capability supply: `docs/core/communication.md`, `docs/core/mediation.md`, `legacy:docs/specs/20260703-worker_control_protocol.md`, `legacy:docs/specs/20260703-workspace_synchronization.md`, `legacy:docs/specs/20260703-worker_agent_capability.md`
- Vault and provider credentials: `docs/core/vault.md`, `legacy:docs/specs/20260704-vault_backend_implementation.md`, `legacy:docs/specs/20260721-provider_subscription_accounts.md`
- Administrator-directed App/Web update delivery: `legacy:docs/specs/20260910-app_update_delivery.md`
- Product releases and worker images: `legacy:docs/specs/20260829-release_management.md`, `legacy:docs/specs/20260708-container_image_packaging.md`, `legacy:docs/specs/20260721-worker_execution_environment_images.md`
- Deployment host profiles, dependency classes, and requirement-check verdicts: `legacy:docs/specs/20260909-deployment_host_requirements.md`
- Operator projections: `skills/openkit-ops/references/nanocore-deployment-modes.en.md`, `skills/openkit-ops/references/nanocore-data-root-config.en.md`

## Known Debt

### Deployment Owner-Map Generation Debt

The Owner And Projection Index is a hand-written derivable projection. Owner: the Generated family in root `AGENTS.md` section DM, with the linked Core and specification headers as source facts. Activation: when a generator slice is authorized, replace the list with a generated owner map and a `--check` drift gate.

### Deployment Type-Classification Debt

Whether this link-index residue should remain a reference document is unresolved. Owner: the Reference family in root `AGENTS.md` section DM, resolved by an engineer. Activation: after this documentation-separation program closes, classify the stable residue without treating this guide as authority.
