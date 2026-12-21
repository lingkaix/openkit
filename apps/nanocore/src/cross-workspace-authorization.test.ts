import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATION_REGISTRY, type OperationId } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { CreateLightAppResponseSchema } from '@openkit/protocol/retained';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { createBetterAuth } from './auth/better-auth.js';
import { getLightApp, listRecords } from './generative-kernel/commands.js';
import { FsStore } from './lib/store.js';
import {
  denySchedulerAdmissionEntry,
  listSchedulerAdmissionEntriesForWorkspace,
} from './scheduler-records.js';
import { createApp } from './test-support/app.js';
import { serializeKnowledgePageFixture } from './test-support/knowledge-page.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { createTestQueueEntry } from './test-support/scheduler-admissions.js';
import { createTestCoreDb, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { readTestWorkspaceNotebookSelection } from './test-support/workspace-notebook.js';

type RowKind = 'covered' | 'no-scoped-identifier' | 'skipped';

const ROWS: readonly (readonly [string, RowKind] | readonly [string, RowKind, string])[] = [
  ['caller.read', 'skipped', 'fixture too heavy for slice 1'],
  ['channel.discord.status', 'no-scoped-identifier'],
  ['channel.discord.pair', 'no-scoped-identifier'],
  ['notification.list', 'no-scoped-identifier'],
  ['notification.send', 'skipped', 'delivery notification fixture is too heavy for this slice'],
  ['runtime.agent-environment-read', 'no-scoped-identifier'],
  ['runtime.agent-environment-update', 'no-scoped-identifier'],
  ['runtime.reload', 'no-scoped-identifier'],
  ['runtime.file-list', 'no-scoped-identifier'],
  [
    'runtime.file-read',
    'skipped',
    'server-scoped runtime operation is outside Workspace bearer authority',
  ],
  [
    'runtime.file-create',
    'skipped',
    'server-scoped runtime operation is outside Workspace bearer authority',
  ],
  [
    'runtime.file-update',
    'skipped',
    'server-scoped runtime operation is outside Workspace bearer authority',
  ],
  ['runtime.file-delete', 'no-scoped-identifier'],
  ['runtime.schemas', 'no-scoped-identifier'],
  [
    'runtime.validate',
    'skipped',
    'server-scoped runtime operation is outside Workspace bearer authority',
  ],
  ['provider-subscription.provider-list', 'no-scoped-identifier'],
  ['provider-subscription.account-list', 'no-scoped-identifier'],
  ['provider-subscription.account-create', 'no-scoped-identifier'],
  ['provider-subscription.account-update', 'no-scoped-identifier'],
  ['provider-subscription.codex-settings', 'no-scoped-identifier'],
  ['provider-subscription.account-use-reset', 'no-scoped-identifier'],
  ['provider-subscription.account-delete', 'no-scoped-identifier'],
  ['provider-subscription.account-status', 'no-scoped-identifier'],
  ['provider-subscription.login-import', 'no-scoped-identifier'],
  ['provider-subscription.login-start', 'no-scoped-identifier'],
  ['provider-subscription.login-cancel', 'no-scoped-identifier'],
  ['provider-subscription.account-logout', 'no-scoped-identifier'],
  ['provider-subscription.account-quota', 'no-scoped-identifier'],
  ['provider-subscription.account-auto-topup', 'no-scoped-identifier'],
  ['local-ai.status', 'no-scoped-identifier'],
  ['local-ai.enable', 'no-scoped-identifier'],
  ['local-ai.disable', 'no-scoped-identifier'],
  ['vault.login-list', 'no-scoped-identifier'],
  ['vault.login-quarantine', 'no-scoped-identifier'],
  ['vault.login-release', 'no-scoped-identifier'],
  ['vault.binding-deliver', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.binding-replace', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.binding-revoke', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.server-mcp-injection-plan-list', 'no-scoped-identifier'],
  ['vault.server-mcp-injection-receipt-list', 'no-scoped-identifier'],
  ['vault.grant-request', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.grant-request-list', 'covered'],
  ['vault.grant-issue', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.status', 'no-scoped-identifier'],
  ['vault.unlock', 'no-scoped-identifier'],
  ['vault.lock', 'no-scoped-identifier'],
  ['vault.bootstrap-codex-auth', 'no-scoped-identifier'],
  ['vault.provider-api-key-set', 'no-scoped-identifier'],
  ['vault.secret-create', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.secret-rotate', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.secret-revoke', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.grant-create', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.grant-narrow', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.grant-withdraw', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.grant-revoke', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.reference-rebind', 'skipped', 'fixture too heavy for slice 1'],
  ['vault.reference-list', 'covered'],
  ['vault.grant-list', 'covered'],
  ['vault.injection-plan-list', 'covered'],
  ['vault.injection-receipt-list', 'covered'],
  ['vault.use-list', 'covered'],
  ['vault.server-use-list', 'no-scoped-identifier'],
  ['app.search', 'no-scoped-identifier'],
  ['environment.snapshot-list', 'covered'],
  ['environment.snapshot-read', 'skipped', 'AEP snapshot fixture is too heavy for this slice'],
  ['automation.list', 'no-scoped-identifier'],
  ['automation.history', 'skipped', 'opaque child fixture is too heavy for slice 1'],
  ['automation.create', 'skipped', 'fixture too heavy for slice 1'],
  ['automation.update', 'skipped', 'opaque child fixture is too heavy for slice 1'],
  ['automation.delete', 'skipped', 'opaque child fixture is too heavy for slice 1'],
  ['automation.event-admit', 'skipped', 'fixture too heavy for slice 1'],
  ['scheduler.list', 'covered'],
  ['scheduler.retry', 'covered'],
  ['scheduler.cancel', 'covered'],
  ['recovery.worker-list', 'no-scoped-identifier'],
  ['recovery.checkpoint-retry', 'skipped', 'fixture too heavy for slice 1'],
  ['action.search', 'covered'],
  ['action.describe', 'covered'],
  ['action.read', 'covered'],
  ['action.call', 'covered'],
  ['kernel.apps.get', 'covered'],
  ['kernel.records.create', 'covered'],
  ['kernel.apps.list', 'covered'],
  ['kernel.apps.create', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.schema.update', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.apps.retire', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.records.list', 'covered'],
  ['kernel.records.get', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.records.update', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.records.batch', 'skipped', 'fixture too heavy for slice 1'],
  ['generative-ui.publish', 'skipped', 'fixture too heavy for slice 1'],
  ['generative-ui.get', 'skipped', 'fixture too heavy for slice 1'],
  ['generative-ui.resource', 'skipped', 'fixture too heavy for slice 1'],
  ['generative-ui.refresh', 'skipped', 'fixture too heavy for slice 1'],
  ['generative-ui.action', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.create', 'no-scoped-identifier'],
  ['workspace.read', 'covered'],
  ['workspace.update', 'covered'],
  ['workspace.repository-supply', 'covered'],
  ['workspace.dashboard', 'covered'],
  ['workspace.list', 'no-scoped-identifier'],
  ['workspace.resources', 'covered'],
  ['workspace.resource-access-request', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.resource-access-apply', 'skipped', 'opaque child fixture is too heavy for slice 1'],
  [
    'workspace.export',
    'skipped',
    'administrator-only operation; non-admin lacks grant in Workspace A',
  ],
  ['workspace.archive-download', 'skipped', 'streaming fixture is outside slice 1'],
  ['workspace.member-list', 'covered'],
  ['workspace.invitation-list', 'covered'],
  ['workspace.invitation-create', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.my-invitation-list', 'no-scoped-identifier'],
  ['workspace.my-invitation-accept', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.my-invitation-decline', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.invitation-revoke', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.invitation-preview', 'no-scoped-identifier'],
  [
    'workspace.invitation-redeem',
    'skipped',
    'one-time invitation-link fixture is too heavy for slice 1',
  ],
  ['workspace.member-remove', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.leave', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.ownership-transfer', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.access-recovery-read', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.access-recover', 'skipped', 'fixture too heavy for slice 1'],
  ['user.disable', 'no-scoped-identifier'],
  ['user.lookup', 'no-scoped-identifier'],
  ['user.registration-invite', 'no-scoped-identifier'],
  ['workspace.retire-quarantined', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.archive', 'covered'],
  ['workspace.unarchive', 'covered'],
  ['workspace.delete', 'skipped', 'fixture too heavy for slice 1'],
  ['workspace.deleted-recover', 'skipped', 'fixture too heavy for slice 1'],
  ['thread.list', 'covered'],
  ['thread.update', 'covered'],
  ['thread.archive', 'covered'],
  ['thread.create', 'covered'],
  ['thread.read', 'covered'],
  ['thread.timeline', 'covered'],
  ['thread.item-body', 'covered'],
  ['thread.items', 'covered'],
  ['thread.read-state', 'covered'],
  ['thread.mark-read', 'covered'],
  ['thread.dashboard', 'covered'],
  ['turn.start', 'skipped', 'fixture too heavy for slice 1'],
  ['turn.interrupt', 'covered'],
  ['turn.feedback', 'covered'],
  ['turn.read', 'covered'],
  ['knowledge.ask', 'covered'],
  ['knowledge.tell', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.maintain', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.answer', 'covered'],
  ['knowledge.source.list', 'covered'],
  ['knowledge.source.register', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.source.read', 'covered'],
  ['knowledge.indexes', 'covered'],
  ['knowledge.retrieval', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.context.prepare', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.proposal.draft', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.repair.suggest', 'covered'],
  ['knowledge.health.check', 'covered'],
  ['knowledge.proposal.read', 'covered'],
  ['knowledge.proposal.decide', 'covered'],
  ['knowledge.proposal.reverse', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.schema.apply', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.schema.preview', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.notebook.history', 'covered'],
  ['knowledge.notebook.diff', 'covered'],
  ['knowledge.notebook.restore', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.notebook.update', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.notebook.list', 'covered'],
  ['knowledge.notebook.create', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.notebook.delete', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.package.export', 'skipped', 'streaming fixture is outside slice 1'],
  ['knowledge.package.import', 'skipped', 'streaming fixture is outside slice 1'],
  ['memory.ask', 'skipped', 'fixture too heavy for slice 1'],
  ['memory.tell', 'skipped', 'fixture too heavy for slice 1'],
  ['memory.maintain', 'skipped', 'fixture too heavy for slice 1'],
  ['memory.proposal.read', 'skipped', 'fixture too heavy for slice 1'],
  ['memory.proposal.decide', 'skipped', 'fixture too heavy for slice 1'],
  ['memory.search', 'skipped', 'fixture too heavy for slice 1'],
  ['memory.source.register', 'no-scoped-identifier'],
  ['memory.source.list', 'no-scoped-identifier'],
  ['memory.source.read', 'no-scoped-identifier'],
  ['memory.list', 'no-scoped-identifier'],
  ['memory.read', 'no-scoped-identifier'],
  ['memory.create', 'no-scoped-identifier'],
  ['memory.update', 'no-scoped-identifier'],
  ['memory.notebook.history', 'no-scoped-identifier'],
  ['memory.notebook.diff', 'no-scoped-identifier'],
  ['memory.notebook.restore', 'no-scoped-identifier'],
  ['memory.forget.prepare', 'skipped', 'fixture too heavy for slice 1'],
  ['memory.forget', 'skipped', 'fixture too heavy for slice 1'],
  ['artifact.version-list', 'covered'],
  ['artifact.version-read', 'covered'],
  ['artifact.version-commit', 'skipped', 'fixture too heavy for slice 1'],
  ['artifact.version-file-commit', 'skipped', 'streaming fixture is outside slice 1'],
  ['artifact.list', 'covered'],
  ['artifact.read', 'covered'],
  ['artifact.import', 'skipped', 'streaming fixture is outside slice 1'],
  ['artifact.download', 'skipped', 'streaming fixture is outside slice 1'],
  ['artifact.folder-read', 'covered'],
  ['artifact.folder-extract', 'covered'],
  ['artifact.introduce', 'covered'],
  ['artifact.review-list', 'covered'],
  ['artifact.review.select', 'skipped', 'fixture too heavy for slice 1'],
  ['artifact.review.decide', 'skipped', 'fixture too heavy for slice 1'],
  ['goal.create', 'covered'],
  ['goal.intent.revise', 'covered'],
  ['goal.card.create', 'skipped', 'fixture too heavy for slice 1'],
  ['goal.card.edit', 'skipped', 'fixture too heavy for slice 1'],
  ['goal.card.cancel', 'skipped', 'fixture too heavy for slice 1'],
  ['goal.plan.propose', 'skipped', 'fixture too heavy for slice 1'],
  ['goal.plan.approve', 'skipped', 'fixture too heavy for slice 1'],
  ['goal.cancel', 'covered'],
  ['goal.completion.accept', 'skipped', 'fixture too heavy for slice 1'],
  ['goal.read', 'covered'],
  ['sync.review-list', 'covered'],
  ['sync.review-read', 'skipped', 'fixture too heavy for slice 1'],
  ['sync.review-decide', 'skipped', 'fixture too heavy for slice 1'],
  ['sync.input-snapshot-list', 'covered'],
  ['sync.materialization-list', 'covered'],
  ['sync.backend-handle-list', 'covered'],
  ['sync.output-manifest-list', 'covered'],
  ['sync.change-set-list', 'covered'],
  ['sync.staged-review-list', 'covered'],
  ['sync.apply-result-list', 'covered'],
  ['sync.apply-plan-list', 'covered'],
  ['sync.reconciliation-list', 'covered'],
  ['sync.recovery-decide', 'skipped', 'fixture too heavy for slice 1'],
  ['sync.quarantine-list', 'covered'],
  ['sync.apply-result-read', 'skipped', 'fixture too heavy for slice 1'],
  ['conversation.targets', 'covered'],
  ['conversation.navigation', 'covered'],
  ['conversation.submit', 'skipped', 'fixture too heavy for slice 1'],
  ['composer.transcribe', 'skipped', 'fixture too heavy for slice 1'],
  ['task.steer', 'skipped', 'fixture too heavy for slice 1'],
  ['task.start', 'skipped', 'fixture too heavy for slice 1'],
  ['attention.list', 'covered'],
  ['approval.respond', 'skipped', 'opaque child fixture is too heavy for slice 1'],
  ['question.answer', 'skipped', 'fixture too heavy for slice 1'],
  ['pending-request.withdraw', 'skipped', 'fixture too heavy for slice 1'],
  ['agent.start', 'covered'],
  ['agent.health-refresh', 'covered'],
  ['agent.list', 'no-scoped-identifier'],
  ['agent.read', 'no-scoped-identifier'],
  ['catalog.read', 'covered'],
  ['catalog.skill-list', 'covered'],
  ['catalog.skill-import', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-version-list', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-update-check', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-version-read', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-content-read', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-diff', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-remove', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-purge', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-candidate-submit', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-candidate-decide', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-candidate-withdraw', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-select', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.skill-pin', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.mcp-list', 'covered'],
  ['catalog.mcp-create', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.mcp-stage-version', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.mcp-remove', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.mcp-select', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.mcp-binding', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.plugin-list', 'covered'],
  ['catalog.plugin-import', 'skipped', 'fixture too heavy for slice 1'],
  [
    'administration.mcp-discovery-preview',
    'skipped',
    'administrator-scoped preview is outside Workspace bearer authority',
  ],
  [
    'administration.connector-stage',
    'skipped',
    'Staging requires delegated administrator supply authority even for the caller’s own Workspace catalog.',
  ],
  [
    'administration.connector-inspect',
    'skipped',
    'Inspection requires administrator admission before the Workspace catalog read check.',
  ],
  [
    'administration.connector-select',
    'skipped',
    'Selection requires delegated administrator supply authority before catalog and connection audience checks.',
  ],
  [
    'administration.connector-disable',
    'skipped',
    'Disabling a Workspace binding requires delegated administrator supply authority unavailable to the Workspace caller.',
  ],
  [
    'administration.connector-remove',
    'skipped',
    'Removing a Workspace catalog entry requires delegated administrator supply authority unavailable to the Workspace caller.',
  ],
  ['administration.server-mcp-list', 'no-scoped-identifier'],
  ['administration.server-mcp-read', 'no-scoped-identifier'],
  ['administration.server-mcp-create', 'no-scoped-identifier'],
  ['administration.server-mcp-stage-version', 'no-scoped-identifier'],
  ['administration.server-mcp-select-version', 'no-scoped-identifier'],
  ['administration.server-mcp-update-binding', 'no-scoped-identifier'],
  ['administration.server-mcp-remove', 'no-scoped-identifier'],
  ['vault.server-mcp-secret-create', 'no-scoped-identifier'],
  ['vault.server-mcp-secret-rotate', 'no-scoped-identifier'],
  ['vault.server-mcp-secret-revoke', 'no-scoped-identifier'],
  ['vault.server-mcp-reference-list', 'no-scoped-identifier'],
  ['vault.server-mcp-grant-create', 'no-scoped-identifier'],
  ['vault.server-mcp-grant-list', 'no-scoped-identifier'],
  ['vault.server-mcp-grant-revoke', 'no-scoped-identifier'],
  ['vault.server-mcp-grant-narrow', 'no-scoped-identifier'],
  ['catalog.shared-mcp-list', 'covered'],
  ['catalog.shared-mcp-set-disabled', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.server.maintain', 'no-scoped-identifier'],
  ['knowledge.server.tell', 'no-scoped-identifier'],
  ['thread.server.list', 'no-scoped-identifier'],
  ['thread.server.read', 'skipped', 'fixture too heavy for slice 1'],
  ['turn.server.interrupt', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.server.proposal.read', 'skipped', 'fixture too heavy for slice 1'],
  ['knowledge.server.proposal.decide', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.light-app-list', 'covered'],
  ['catalog.light-app-read', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.light-app-import', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.light-app-history-import', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.light-app-export', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.light-app-select', 'skipped', 'fixture too heavy for slice 1'],
  ['catalog.light-app-pin', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.apps.instantiate', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.schema.activate', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.snapshots.list', 'covered'],
  ['kernel.snapshots.rollback', 'skipped', 'fixture too heavy for slice 1'],
  ['kernel.format.upgrade', 'skipped', 'fixture too heavy for slice 1'],
  ['worker.list', 'covered'],
  ['usage.read', 'covered'],
  ['audit.workspace-list', 'covered'],
  ['audit.server-list', 'skipped', 'fixture too heavy for slice 1'],
  ['evidence.bundle-list', 'covered'],
  ['evidence.runtime-list', 'covered'],
  ['permission.workspace-list', 'covered'],
  ['permission.server-list', 'no-scoped-identifier'],
  ['material.list', 'covered'],
  ['material.create', 'skipped', 'fixture too heavy for slice 1'],
  ['material.read', 'covered'],
  ['material.revision-list', 'covered'],
  ['material.revision-save', 'covered'],
  ['material.revision-read', 'covered'],
  ['material.thread-read', 'covered'],
  ['material.bind', 'covered'],
  ['material.unbind', 'skipped', 'fixture too heavy for slice 1'],
  ['material.exclude', 'skipped', 'fixture too heavy for slice 1'],
  ['material.restore', 'skipped', 'fixture too heavy for slice 1'],
  ['evaluation.candidate-set-create', 'skipped', 'fixture too heavy for slice 1'],
  ['evaluation.candidate-set-list', 'covered'],
  ['evaluation.candidate-set-read', 'skipped', 'fixture too heavy for slice 1'],
  ['evaluation.candidate-set-select', 'skipped', 'fixture too heavy for slice 1'],
  ['evaluation.judgement-add', 'skipped', 'fixture too heavy for slice 1'],
  ['material.range-correct', 'skipped', 'fixture too heavy for slice 1'],
  ['worker-environment.list', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['worker-environment.select', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['worker-environment.status', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['worker-environment.purge', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['worker-environment.prepare', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['worker-environment.recover', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['worker-environment.activate', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['administration.report-prepare', 'skipped', 'fixture too heavy for slice 1'],
  ['administration.configuration-apply', 'skipped', 'fixture too heavy for slice 1'],
  ['administration.conversation-submit', 'skipped', 'fixture too heavy for slice 1'],
  ['administration.cleanup-read', 'no-scoped-identifier'],
  ['administration.attempt-abandon', 'skipped', 'opaque child fixture is too heavy for slice 1'],
  ['administration.sandbox-hold-read', 'no-scoped-identifier'],
  ['app-update.preflight', 'no-scoped-identifier'],
  ['app-update.prepare', 'no-scoped-identifier'],
  ['app-update.start', 'no-scoped-identifier'],
  ['app-update.status', 'no-scoped-identifier'],
  ['diagnostics.app', 'no-scoped-identifier'],
  ['diagnostics.setup', 'no-scoped-identifier'],
  ['nanohost.enroll', 'no-scoped-identifier'],
  ['nanohost.runtime-target', 'no-scoped-identifier'],
  ['nanohost.token-issue', 'no-scoped-identifier'],
  ['nanohost.token-rotate', 'no-scoped-identifier'],
  ['nanohost.token-rotation-abort', 'no-scoped-identifier'],
  ['nanohost.decommission', 'no-scoped-identifier'],
  ['backup.create', 'no-scoped-identifier'],
  ['backup.verify', 'no-scoped-identifier'],
  ['storage.layout-report', 'no-scoped-identifier'],
  ['workspace.backup-capture', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['workspace.backup-verify', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['workspace.backup-restore', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['workspace.recovery-inspect', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['workspace.recovery-finish', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['workspace.recovery-abandon', 'skipped', 'owned by an open runtime, storage, or NanoHost tree'],
  ['workspace.backup-download', 'skipped', 'streaming fixture is outside slice 1'],
  ['token.my-admin-list', 'no-scoped-identifier'],
  ['token.my-admin-default', 'no-scoped-identifier'],
  ['token.set-delegation', 'no-scoped-identifier'],
  ['token.create', 'skipped', 'fixture too heavy for slice 1'],
  [
    'token.rotate',
    'skipped',
    'server-scoped token operation is outside Workspace bearer authority',
  ],
  ['bootstrap.consume', 'no-scoped-identifier'],
  ['credential.list', 'no-scoped-identifier'],
  [
    'credential.revoke',
    'skipped',
    'server-scoped credential operation is outside Workspace bearer authority',
  ],
  ['policy.write', 'skipped', 'native operation has no public JSON route in this slice'],
  ['mcp.call-tool', 'skipped', 'native operation has no public JSON route in this slice'],
];

type ExpectedRefusal = { readonly status: number; readonly code: string };
type BoundaryFixture = Awaited<ReturnType<typeof createBoundaryFixture>>;
type CoveredCase = {
  readonly id: string;
  readonly expected: ExpectedRefusal;
  readonly input: (fixture: BoundaryFixture) => Record<string, unknown>;
};

const denied = { status: 403, code: 'workspace_access_denied' } as const;
const threadNotFound = { status: 404, code: 'not_found' } as const;
const artifactNotFound = { status: 404, code: 'not_found' } as const;
const secretMarkers = [
  'Boundary B Workspace secret',
  'Boundary B Thread secret',
  'Boundary B Turn secret',
  'Boundary B Item secret',
  'Boundary B Artifact secret',
  'Boundary B Knowledge secret',
  'Boundary B Proposal secret',
  'Boundary B Light App secret',
  'Boundary B Material secret',
  'Boundary B Scheduler secret',
  'Boundary B Goal secret',
];

function requestId(): string {
  return randomUUID();
}

function direct(fixture: BoundaryFixture, extra: Record<string, unknown> = {}) {
  return { workspaceId: fixture.workspaceB.id, ...extra };
}

const recordAction = {
  id: 'add_boundary_record',
  purpose: 'Boundary B Light App secret action.',
  objectType: 'record',
  command: 'kernel.records.create',
  collection: 'boundary_records',
  fields: [{ field: 'secret', dataClass: 'workspace' }],
};

function foreignAction(fixture: BoundaryFixture, extra: Record<string, unknown> = {}) {
  const { appId, schemaDigest, schemaRevision } = fixture.lightAppB;
  return direct(fixture, {
    key: { origin: 'app', appId, actionId: recordAction.id },
    version: schemaDigest,
    bindingRevision: schemaRevision,
    ...extra,
  });
}

function foreignThread(fixture: BoundaryFixture, extra: Record<string, unknown> = {}) {
  return { workspaceId: fixture.workspaceA.id, threadId: fixture.threadB.id, ...extra };
}

function foreignArtifact(fixture: BoundaryFixture, extra: Record<string, unknown> = {}) {
  return { workspaceId: fixture.workspaceA.id, artifactId: fixture.artifactB.id, ...extra };
}

function covered(id: string, expected: ExpectedRefusal, input: CoveredCase['input']): CoveredCase {
  return { id, expected, input };
}

const COVERED_CASES = [
  covered('environment.snapshot-list', denied, (f) => direct(f)),
  covered('scheduler.list', denied, (f) => direct(f)),
  covered('scheduler.cancel', denied, (f) =>
    direct(f, { queueEntryId: f.schedulerEntryB.queueEntryId })
  ),
  covered('scheduler.retry', denied, (f) =>
    direct(f, { queueEntryId: f.schedulerRetryEntryB.queueEntryId })
  ),
  // Mediation, Operation. Workspace admission precedes Action lookup and dispatch.
  covered('action.search', denied, (f) => direct(f, { query: '', limit: 1 })),
  covered('action.describe', denied, (f) => foreignAction(f)),
  covered('action.read', denied, (f) => foreignAction(f, { arguments: {} })),
  covered('action.call', denied, (f) =>
    foreignAction(f, { arguments: { secret: 'Boundary write attempt' }, requestId: requestId() })
  ),
  covered('kernel.apps.list', denied, (f) => direct(f)),
  covered('kernel.apps.get', denied, (f) => direct(f, { appId: f.lightAppB.appId })),
  covered('kernel.records.list', denied, (f) =>
    direct(f, {
      appId: f.lightAppB.appId,
      collection: 'boundary_records',
      schemaRevision: f.lightAppB.schemaRevision,
    })
  ),
  covered('kernel.records.create', denied, (f) =>
    direct(f, {
      appId: f.lightAppB.appId,
      collection: 'boundary_records',
      schemaRevision: f.lightAppB.schemaRevision,
      data: { secret: 'Boundary B Light App secret record' },
      requestId: requestId(),
    })
  ),
  covered('kernel.snapshots.list', denied, (f) => direct(f, { appId: f.lightAppB.appId })),
  covered('workspace.read', denied, (f) => direct(f)),
  covered('workspace.archive', denied, (f) => direct(f)),
  covered('workspace.unarchive', denied, (f) => direct(f)),
  covered('workspace.dashboard', denied, (f) => direct(f)),
  covered('workspace.resources', denied, (f) => direct(f)),
  covered('workspace.member-list', denied, (f) => direct(f)),
  covered('workspace.invitation-list', denied, (f) => direct(f)),
  covered('workspace.update', denied, (f) =>
    direct(f, { requestId: requestId(), name: 'Boundary write attempt' })
  ),
  covered('workspace.repository-supply', denied, (f) =>
    direct(f, { url: 'https://github.com/example/project.git', expectedRevision: null })
  ),
  covered('thread.list', denied, (f) => direct(f)),
  covered('thread.create', denied, (f) =>
    direct(f, { requestId: requestId(), name: 'Boundary thread', visibility: 'workspace' })
  ),
  covered('knowledge.ask', denied, (f) => direct(f, { question: 'What is retained?' })),
  covered('knowledge.answer', denied, (f) => direct(f, { query: 'boundary' })),
  covered('knowledge.source.list', denied, (f) => direct(f)),
  covered('knowledge.source.read', denied, (f) => direct(f, { sourceId: f.knowledgeSourceB.id })),
  covered('knowledge.indexes', denied, (f) => direct(f)),
  covered('knowledge.repair.suggest', denied, (f) => direct(f)),
  covered('knowledge.health.check', denied, (f) => direct(f)),
  covered('knowledge.notebook.history', denied, (f) => direct(f)),
  covered('knowledge.notebook.list', denied, (f) => direct(f)),
  covered('artifact.list', denied, (f) => direct(f)),
  covered('sync.review-list', denied, (f) => direct(f)),
  covered('sync.input-snapshot-list', denied, (f) => direct(f)),
  covered('sync.materialization-list', denied, (f) => direct(f)),
  covered('sync.backend-handle-list', denied, (f) => direct(f)),
  covered('sync.output-manifest-list', denied, (f) => direct(f)),
  covered('sync.change-set-list', denied, (f) => direct(f)),
  covered('sync.staged-review-list', denied, (f) => direct(f)),
  covered('sync.apply-result-list', denied, (f) => direct(f)),
  covered('sync.apply-plan-list', denied, (f) => direct(f)),
  covered('sync.reconciliation-list', denied, (f) => direct(f)),
  covered('sync.quarantine-list', denied, (f) => direct(f)),
  covered('conversation.navigation', denied, (f) => direct(f)),
  covered('attention.list', denied, (f) => direct(f)),
  covered('worker.list', denied, (f) => direct(f)),
  covered('usage.read', denied, (f) => direct(f)),
  covered('audit.workspace-list', denied, (f) => direct(f)),
  covered('evidence.bundle-list', denied, (f) => direct(f)),
  covered('evidence.runtime-list', denied, (f) => direct(f)),
  covered('permission.workspace-list', denied, (f) => direct(f)),
  covered('material.list', denied, (f) => direct(f)),
  covered('evaluation.candidate-set-list', denied, (f) => direct(f)),
  covered('catalog.read', denied, (f) => direct(f)),
  covered('catalog.skill-list', denied, (f) => direct(f)),
  covered('catalog.mcp-list', denied, (f) => direct(f)),
  covered('catalog.plugin-list', denied, (f) => direct(f)),
  covered('catalog.shared-mcp-list', denied, (f) => direct(f)),
  covered('catalog.light-app-list', denied, (f) => direct(f)),
  covered('vault.reference-list', denied, (f) => direct(f)),
  covered('vault.grant-list', denied, (f) => direct(f)),
  covered('vault.injection-plan-list', denied, (f) => direct(f)),
  covered('vault.injection-receipt-list', denied, (f) => direct(f)),
  covered('vault.use-list', denied, (f) => direct(f)),
  covered('agent.start', denied, (f) =>
    direct(f, {
      scopeKey: `chat:${f.threadB.id}`,
      expectedRevision: 1,
      requestId: requestId(),
    })
  ),
  covered('agent.health-refresh', denied, (f) => direct(f)),
  covered('goal.create', denied, (f) =>
    direct(f, { requestId: requestId(), intent: 'Boundary goal' })
  ),
  covered('goal.read', denied, (f) =>
    direct(f, { threadId: f.goalB.threadId, goalId: f.goalB.goalId })
  ),
  covered('goal.intent.revise', denied, (f) =>
    direct(f, {
      threadId: f.goalB.threadId,
      goalId: f.goalB.goalId,
      requestId: requestId(),
      expectedRevision: f.goalB.intentRevision,
      intent: 'Boundary B Goal secret mutation',
    })
  ),
  covered('goal.cancel', denied, (f) =>
    direct(f, {
      threadId: f.goalB.threadId,
      goalId: f.goalB.goalId,
      requestId: requestId(),
      expectedRevision: f.goalB.changeRevision,
      reason: 'Boundary B Goal secret cancellation',
    })
  ),
  covered('thread.update', threadNotFound, (f) =>
    foreignThread(f, { requestId: requestId(), name: 'Changed by caller A' })
  ),
  covered('thread.archive', threadNotFound, (f) => foreignThread(f, { requestId: requestId() })),
  covered('thread.read', threadNotFound, (f) => foreignThread(f)),
  covered('thread.timeline', threadNotFound, (f) => foreignThread(f)),
  covered('thread.item-body', threadNotFound, (f) =>
    foreignThread(f, { turnId: f.turnB.id, itemId: f.itemB.id })
  ),
  covered('thread.items', threadNotFound, (f) => foreignThread(f)),
  covered('thread.read-state', threadNotFound, (f) => foreignThread(f, { itemIds: [f.itemB.id] })),
  covered('thread.mark-read', threadNotFound, (f) => foreignThread(f, { itemIds: [f.itemB.id] })),
  covered('thread.dashboard', threadNotFound, (f) => foreignThread(f)),
  covered('turn.feedback', denied, (f) => ({
    turnId: f.turnB.id,
    rating: 'good',
    note: null,
  })),
  covered('turn.read', denied, (f) => ({
    workspaceId: f.workspaceA.id,
    threadId: f.threadA.id,
    turnId: f.turnB.id,
  })),
  covered('turn.interrupt', denied, (f) => ({
    workspaceId: f.workspaceA.id,
    threadId: f.threadA.id,
    turnId: f.turnB.id,
    requestId: requestId(),
  })),
  covered('artifact.version-list', artifactNotFound, (f) => foreignArtifact(f)),
  covered('artifact.version-read', artifactNotFound, (f) =>
    foreignArtifact(f, { artifactVersion: 1 })
  ),
  covered('artifact.read', artifactNotFound, (f) => foreignArtifact(f)),
  covered('artifact.review-list', artifactNotFound, (f) => foreignArtifact(f)),
  covered('artifact.folder-read', denied, (f) =>
    direct(f, { artifactId: f.artifactFileB.artifactId, artifactVersion: 1, offset: 0 })
  ),
  covered('artifact.folder-extract', denied, (f) =>
    direct(f, { artifactId: f.artifactFileB.artifactId, artifactVersion: 1, offset: 0 })
  ),
  covered('artifact.introduce', artifactNotFound, (f) => ({
    workspaceId: f.workspaceA.id,
    threadId: f.threadA.id,
    artifactId: f.artifactB.id,
    expectedArtifactVersion: 1,
    requestId: requestId(),
  })),
  covered('knowledge.proposal.read', denied, (f) => ({
    workspaceId: f.workspaceA.id,
    proposalId: f.proposalB.id,
  })),
  covered('knowledge.proposal.decide', denied, (f) =>
    direct(f, {
      proposalId: f.proposalB.id,
      requestId: requestId(),
      decision: 'accepted',
      proposalDigest: f.store.knowledgeProposalDigest(f.workspaceB.id, f.proposalB.id),
      baseRevision: f.proposalB.baseRevision,
      candidateRevision: f.proposalB.candidateRevision,
    })
  ),
  covered('knowledge.notebook.diff', denied, (f) =>
    direct(f, {
      baseRevision: f.initialNotebookRevision,
      fromRevision: f.proposalB.baseRevision,
    })
  ),
  covered('material.read', denied, (f) => direct(f, { materialId: f.materialB.materialId })),
  covered('material.revision-list', denied, (f) =>
    direct(f, { materialId: f.materialB.materialId })
  ),
  covered('material.revision-read', denied, (f) =>
    direct(f, { materialId: f.materialB.materialId, revisionId: f.materialB.revisionId })
  ),
  covered('material.revision-save', denied, (f) => {
    const content = 'Boundary B Material secret mutation';
    return direct(f, {
      materialId: f.materialB.materialId,
      requestId: requestId(),
      expectedRevisionId: f.materialB.revisionId,
      content,
      contentDigest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
    });
  }),
  covered('material.bind', denied, (f) =>
    direct(f, {
      threadId: f.threadB.id,
      materialId: f.materialB.materialId,
      requestId: requestId(),
      expectedBindingState: 'not_bound',
    })
  ),
  covered('material.thread-read', threadNotFound, (f) => foreignThread(f)),
  covered('conversation.targets', threadNotFound, (f) => foreignThread(f)),
  covered('vault.grant-request-list', threadNotFound, (f) => foreignThread(f)),
] satisfies readonly CoveredCase[];

async function createBoundaryFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-cross-workspace-authz-'));
  const coreDb = createTestCoreDb(dataRoot);
  const callerUserId = ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const workspaceA = await store.createWorkspace('Boundary A Workspace');
  const workspaceB = await store.createWorkspace('Boundary B Workspace secret');
  const ownerSignup = await createBetterAuth(coreDb, {
    openKitConfig: { auth: { signup: { enabled: true } } },
    env: {},
  }).api.signUpEmail({
    body: {
      email: 'boundary-owner@example.invalid',
      name: 'Boundary owner',
      password: randomUUID(),
    },
  });
  const ownerUserId = ownerSignup.user.id;
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspaceA.id, ownerUserId: callerUserId });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspaceB.id, ownerUserId });
  const threadA = await store.createThread(
    workspaceA.id,
    'Boundary A Thread',
    undefined,
    'conversation',
    {
      visibility: 'workspace',
    }
  );
  const threadB = await store.createThread(
    workspaceB.id,
    'Boundary B Thread secret',
    undefined,
    'conversation',
    {
      visibility: 'workspace',
    }
  );
  const threadSchedulerB = await store.createThread(
    workspaceB.id,
    'Boundary B Scheduler secret thread',
    undefined,
    'conversation',
    {
      visibility: 'workspace',
    }
  );
  const turnB = await store.createTurn(
    workspaceB.id,
    threadB.id,
    'Boundary B Turn secret',
    { kind: 'user', id: ownerUserId },
    null,
    { agentId: 'agent_boundary_fixture' }
  );
  const turnSchedulerB = await store.createTurn(
    workspaceB.id,
    threadSchedulerB.id,
    'Boundary B Scheduler secret retry turn',
    { kind: 'user', id: ownerUserId },
    null,
    { agentId: 'agent_boundary_fixture' }
  );
  const itemB = await store.createItem({
    id: allocateEntityId('it'),
    owner: { kind: 'workspace', workspaceId: workspaceB.id },
    threadId: threadB.id,
    turnId: turnB.id,
    type: 'user-message',
    status: 'completed',
    actor: turnB.triggerActor,
    text: 'Boundary B Item secret',
    createdAt: turnB.startedAt!,
    completedAt: turnB.startedAt!,
  });
  const artifactContent = 'Boundary B Artifact secret\n';
  const artifactDigest = `sha256:${createHash('sha256').update(artifactContent, 'utf8').digest('hex')}`;
  const artifactRequestId = requestId();
  const artifactB = await store.createArtifact({
    id: allocateEntityId('ar'),
    workspaceId: workspaceB.id,
    threadId: threadB.id,
    turnId: turnB.id,
    kind: 'summary',
    title: 'Boundary B Artifact secret',
    status: 'ready',
    summary: null,
    version: 1,
    content: { format: 'text', body: artifactContent },
    contentDigest: artifactDigest,
    lastMutationRequestId: artifactRequestId,
    origin: {
      kind: 'turn-output',
      threadId: threadB.id,
      turnId: turnB.id,
      requestId: artifactRequestId,
    },
    createdAt: turnB.startedAt!,
    updatedAt: turnB.startedAt!,
  });
  const ownerToken = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId,
    scope: 'workspace',
    workspaceIds: [workspaceB.id],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const token = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: callerUserId,
    scope: 'workspace',
    workspaceIds: [workspaceA.id],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const app = createApp({ mode: 'server', coreDb, dataRoot, store });
  const ownerJson = async (
    operation: OperationId,
    selectors: Record<string, unknown>,
    input: Record<string, unknown>,
    expectedStatus: number,
    headers: Record<string, string> = {}
  ) => {
    const response = await app.request(
      ...operationRequest(operation, selectors, {
        headers: { authorization: `Bearer ${ownerToken.secret}`, ...headers },
        body: JSON.stringify(input),
      })
    );
    if (response.status !== expectedStatus)
      throw new Error(`${operation} fixture failed: ${await response.text()}`);
    return (await response.json()) as Record<string, unknown>;
  };
  const lightAppB = await ownerJson(
    'kernel.apps.create',
    { workspaceId: workspaceB.id },
    {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Boundary B Light App secret',
      purpose: 'Boundary B Light App secret purpose.',
      exports: [recordAction],
      collections: [
        {
          name: 'boundary_records',
          type: 'base',
          description: 'Boundary records.',
          fields: [
            {
              name: 'secret',
              type: 'text',
              required: true,
              description: 'Boundary B Light App secret field.',
            },
          ],
          indexes: [],
        },
      ],
    },
    201,
    { 'x-openkit-request-id': requestId() }
  );
  await ownerJson(
    'kernel.records.create',
    { workspaceId: workspaceB.id },
    {
      appId: lightAppB.appId,
      collection: 'boundary_records',
      schemaRevision: lightAppB.schemaRevision,
      data: { secret: 'Boundary B Light App secret record' },
      requestId: requestId(),
    },
    200
  );
  const zipArtifactBytes = Buffer.from(
    'UEsDBBQAAAAIAKFqgl05iXaHJwAAACUAAAAeAAAAQm91bmRhcnkgQiBBcnRpZmFjdCBzZWNyZXQudHh0c8ovzUtJLKpUcFJwLCrJTEtMLlEoTk0uSi1RSMvMSVVIyk+p5AIAUEsBAhQDFAAAAAgAoWqCXTmJdocnAAAAJQAAAB4AAAAAAAAAAAAAAIABAAAAAEJvdW5kYXJ5IEIgQXJ0aWZhY3Qgc2VjcmV0LnR4dFBLBQYAAAAAAQABAEwAAABjAAAAAAA=',
    'base64'
  );
  const artifactFileDigest = `sha256:${createHash('sha256').update(zipArtifactBytes).digest('hex')}`;
  const artifactImportResponse = await app.request(
    `/api/app/operations/artifact.import?${new URLSearchParams({
      workspaceId: workspaceB.id,
      title: 'Boundary B Artifact secret folder',
      mediaType: 'application/zip',
      contentDigest: artifactFileDigest,
      byteLength: String(zipArtifactBytes.byteLength),
    })}`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ownerToken.secret}`,
        'content-type': 'application/zip',
        'x-openkit-request-id': requestId(),
      },
      body: zipArtifactBytes,
    }
  );
  if (artifactImportResponse.status !== 201)
    throw new Error(`artifact.import fixture failed: ${await artifactImportResponse.text()}`);
  const artifactFileB = (await artifactImportResponse.json()) as {
    artifactId: string;
    artifactVersion: number;
  };
  const sourceResponse = await ownerJson(
    'knowledge.source.register',
    { workspaceId: workspaceB.id },
    {
      requestId: requestId(),
      kind: 'document',
      title: 'Boundary B Knowledge secret source',
      content: 'Boundary B Knowledge secret source body.',
      uri: 'file://boundary-source.md',
      originatingThreadId: threadB.id,
    },
    200
  );
  const knowledgeSourceB = sourceResponse.source as { id: string };
  const materialB = await ownerJson(
    'material.create',
    { workspaceId: workspaceB.id },
    {
      requestId: requestId(),
      title: 'Boundary B Material secret',
      kind: 'markdown',
      sensitivity: 'internal',
    },
    201
  );
  const materialContent = '# Boundary B Material secret\n';
  const materialRevisionB = await ownerJson(
    'material.revision-save',
    { workspaceId: workspaceB.id, materialId: materialB.materialId as string },
    {
      requestId: requestId(),
      expectedRevisionId: null,
      content: materialContent,
      contentDigest: `sha256:${createHash('sha256').update(materialContent).digest('hex')}`,
    },
    201
  );
  const goalViewB = await ownerJson(
    'goal.create',
    { workspaceId: workspaceB.id },
    {
      requestId: requestId(),
      intent: 'Boundary B Goal secret',
    },
    200
  );
  const goalB = goalViewB.goal as {
    goalId: string;
    threadId: string;
    intentRevision: number;
    changeRevision: number;
  };
  const schedulerEntryB = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'queue_boundary_b',
    workspaceId: workspaceB.id,
    threadId: threadB.id,
    turnId: turnB.id,
    triggerActor: { kind: 'user', id: ownerUserId },
    requestedAgentId: 'agent_boundary_fixture',
    text: 'Boundary B Scheduler secret',
  });
  const schedulerRetryQueuedB = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'queue_boundary_b_retry',
    workspaceId: workspaceB.id,
    threadId: threadSchedulerB.id,
    turnId: turnSchedulerB.id,
    triggerActor: { kind: 'user', id: ownerUserId },
    requestedAgentId: 'agent_boundary_fixture',
    text: 'Boundary B Scheduler secret retry',
  });
  const schedulerRetryEntryB = denySchedulerAdmissionEntry(coreDb, {
    queueEntryId: schedulerRetryQueuedB.queueEntryId,
    denialReason: 'authority-denied',
  });
  const initialNotebookRevision = readTestWorkspaceNotebookSelection(dataRoot, workspaceB.id).head
    .notebookCommit;
  const publishInput = {
    workspaceId: workspaceB.id,
    requestId: requestId(),
    baseRevision: initialNotebookRevision,
    path: 'boundary.md',
    content: serializeKnowledgePageFixture(
      {
        title: 'Boundary B Knowledge secret',
        content: 'Boundary B Knowledge secret body.',
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      },
      { kind: 'workspace', workspaceId: workspaceB.id }
    ),
    summary: 'Publish boundary Knowledge',
  };
  const publishResponse = await app.request(
    ...operationRequest(
      'knowledge.notebook.create',
      {},
      {
        headers: { authorization: `Bearer ${ownerToken.secret}` },
        body: JSON.stringify(publishInput),
      }
    )
  );
  if (publishResponse.status !== 200)
    throw new Error(`Knowledge fixture publication failed: ${await publishResponse.text()}`);
  const baseRevision = readTestWorkspaceNotebookSelection(dataRoot, workspaceB.id).head
    .notebookCommit;
  const proposalB = await store.createKnowledgeProposal({
    workspaceId: workspaceB.id,
    requestId: requestId(),
    baseRevision,
    changes: [
      {
        path: 'proposal.md',
        content: serializeKnowledgePageFixture(
          {
            title: 'Boundary B Proposal secret',
            content: 'Boundary B Proposal secret body.',
            createdAt: '2026-12-02T00:00:00.000Z',
            updatedAt: '2026-12-02T00:00:00.000Z',
          },
          { kind: 'workspace', workspaceId: workspaceB.id }
        ),
      },
    ],
    summary: 'Boundary B Proposal secret proposal',
    sourceReferences: [],
    verifiedExternalReferences: [],
    producer: { kind: 'user', id: ownerUserId },
    createdAt: '2026-12-02T00:00:00.000Z',
  });
  return {
    app,
    artifactB,
    artifactFileB,
    coreDb,
    dataRoot,
    goalB,
    initialNotebookRevision,
    itemB,
    knowledgeSourceB,
    ownerTokenSecret: ownerToken.secret,
    lightAppB: CreateLightAppResponseSchema.parse(lightAppB),
    materialB: {
      ...(materialB as { materialId: string }),
      revisionId: materialRevisionB.revisionId as string,
    },
    proposalB,
    schedulerEntryB,
    schedulerRetryEntryB,
    store,
    threadA,
    threadB,
    tokenSecret: token.secret,
    turnB,
    workspaceA,
    workspaceB,
  };
}

async function ownerRead(
  fixture: BoundaryFixture,
  operation: OperationId,
  input: Record<string, unknown>
) {
  const response = await fixture.app.request(
    ...operationRequest(
      operation,
      {},
      {
        headers: { authorization: `Bearer ${fixture.ownerTokenSecret}` },
        body: JSON.stringify(input),
      }
    )
  );
  if (response.status !== 200)
    throw new Error(`${operation} owner read failed: ${await response.text()}`);
  return response.json();
}

async function materialSnapshot(fixture: BoundaryFixture) {
  const workspaceId = fixture.workspaceB.id;
  const materialId = fixture.materialB.materialId;
  const [materials, revisions, boundMaterial] = await Promise.all([
    ownerRead(fixture, 'material.list', { workspaceId }),
    ownerRead(fixture, 'material.revision-list', { workspaceId, materialId }),
    ownerRead(fixture, 'material.thread-read', { workspaceId, threadId: fixture.threadB.id }),
  ]);
  return { boundMaterial, materials, revisions };
}

function goalSnapshot(fixture: BoundaryFixture) {
  return ownerRead(fixture, 'goal.read', {
    workspaceId: fixture.workspaceB.id,
    threadId: fixture.goalB.threadId,
    goalId: fixture.goalB.goalId,
  });
}

async function ownerSnapshot(fixture: BoundaryFixture, mutating: boolean) {
  const turns = fixture.store.listThreadTurns(fixture.workspaceB.id, fixture.threadB.id);
  const items = fixture.store.listThreadItems(fixture.workspaceB.id, fixture.threadB.id);
  return JSON.stringify({
    artifacts: fixture.store.listArtifacts(fixture.workspaceB.id),
    artifactFolder: mutating
      ? await ownerRead(fixture, 'artifact.folder-read', {
          workspaceId: fixture.workspaceB.id,
          artifactId: fixture.artifactFileB.artifactId,
          artifactVersion: 1,
          offset: 0,
        })
      : null,
    goal: mutating ? await goalSnapshot(fixture) : null,
    items,
    knowledge: mutating
      ? {
          notebookHead: readTestWorkspaceNotebookSelection(fixture.dataRoot, fixture.workspaceB.id)
            .head.notebookCommit,
          reviews: fixture.store.listKnowledgeProposalReviewDecisions(fixture.workspaceB.id),
        }
      : null,
    lightApp: mutating
      ? {
          app: getLightApp(fixture.dataRoot, fixture.workspaceB.id, fixture.lightAppB.appId),
          records: listRecords(
            fixture.dataRoot,
            fixture.workspaceB.id,
            fixture.lightAppB.appId,
            'boundary_records',
            { schemaRevision: fixture.lightAppB.schemaRevision }
          ),
        }
      : null,
    materials: mutating ? await materialSnapshot(fixture) : null,
    proposals: mutating ? fixture.store.listKnowledgeProposals(fixture.workspaceB.id) : [],
    scheduler: mutating
      ? listSchedulerAdmissionEntriesForWorkspace(fixture.coreDb, {
          workspaceId: fixture.workspaceB.id,
          statuses: ['queued', 'denied'],
        })
      : [],
    threads: fixture.store.listThreads(fixture.workspaceB.id),
    turns,
    workspace: fixture.store.getWorkspace(fixture.workspaceB.id),
  });
}

let fixture: BoundaryFixture;

beforeAll(async () => {
  fixture = await createBoundaryFixture();
}, 120_000);

afterAll(async () => {
  if (fixture) await disposeTestStore(fixture.dataRoot, fixture.coreDb);
});

describe('cross-Workspace authorization registry coverage', () => {
  it('classifies every registry operation exactly once', () => {
    const rowIds = ROWS.map(([id]) => id);
    expect(new Set(rowIds).size).toBe(rowIds.length);
    expect([...rowIds].sort()).toEqual(Object.keys(OPERATION_REGISTRY).sort());
    const coveredIds = new Set(COVERED_CASES.map((boundaryCase) => boundaryCase.id));
    expect(coveredIds.size).toBe(COVERED_CASES.length);
    for (const row of ROWS) {
      const [id, kind, reason] = row;
      expect(['covered', 'no-scoped-identifier', 'skipped']).toContain(kind);
      expect(coveredIds.has(id)).toBe(kind === 'covered');
      if (kind === 'skipped') expect(reason?.trim().length).toBeGreaterThan(0);
      else expect(reason).toBeUndefined();
    }
  });

  for (const boundaryCase of COVERED_CASES) {
    it(`refuses a foreign Workspace reference in ${boundaryCase.id}`, async () => {
      const definition = OPERATION_REGISTRY[boundaryCase.id as keyof typeof OPERATION_REGISTRY];
      const input = boundaryCase.input(fixture);
      const parsed = definition.inputSchema.safeParse(input);
      expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(
        true
      );
      const before = await ownerSnapshot(fixture, definition.mutating);
      const response = await fixture.app.request(
        ...operationRequest(
          boundaryCase.id as OperationId,
          {},
          {
            headers: { authorization: `Bearer ${fixture.tokenSecret}` },
            body: JSON.stringify(input),
          }
        )
      );
      const text = await response.text();
      expect(response.status).toBe(boundaryCase.expected.status);
      expect(JSON.parse(text)).toMatchObject({ code: boundaryCase.expected.code });
      for (const marker of secretMarkers) expect(text).not.toContain(marker);
      if (input.workspaceId !== fixture.workspaceB.id)
        expect(text).not.toContain(fixture.workspaceB.id);
      expect(await ownerSnapshot(fixture, definition.mutating)).toBe(before);
    });
  }
});
