import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkWorkspacePolicyDocument,
  OpenKitConfigSchema,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import type { ActorRef, PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import { applyEdits, modify } from 'jsonc-parser';
import { acquireDataRootLock, DataRootLockError } from '../bootstrap/lock.js';
import { parseStrictRevisionJsonc, type RevisionScope } from '../config/index.js';
import { OperationError } from '../operation-error-core.js';
import { writeFileAtomic } from '../storage/atomic-file-write.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { coreDbPath, workspaceGenerationPath, workspaceLiveDir } from '../storage/fs-layout.js';
import { readInstallationAuditIdInTx } from '../storage/installation-audit.js';
import { upgradeRestoreCopy, withStagedDatabaseWrite } from '../storage/migrate.js';
import {
  buildPolicyInitialSourceIdentity,
  ensureInitialPolicyRevisionInTx,
  type PolicyInitInput,
} from './policy-revision-kind.js';
import { readInitialPolicyRevisionInTx, readPolicyHeadIdInTx } from './policy-revision-sql.js';
import { readAuditEventRowV1, readPermissionDecisionRowV1 } from './retained-records-v1.js';
import { checkPolicyDocument, EMPTY_POLICY_DOCUMENT } from './statements.js';

const MAX_LEGACY_CONFIG_BYTES = 2 * 1024 * 1024;
const JSONC_FORMATTING = { insertSpaces: true, tabSize: 2, eol: '\n' } as const;

/** Result of converting one scope during the stopped one-time a1 Policy upgrade. */
export interface PolicyUpgradeScopeResult {
  readonly scope: RevisionScope;
  readonly origin: 'shipped-defaults' | 'admitted-import';
  readonly revisionId: string;
  readonly contentDigest: string;
  readonly auditEventId: string;
  readonly alreadyCommitted: boolean;
  readonly legacySectionRetired: boolean;
}

/** Result of the stopped one-time a1 Policy upgrade across Core and all active Workspaces. */
export interface PolicyUpgradeResult {
  readonly server: PolicyUpgradeScopeResult;
  readonly workspaces: readonly PolicyUpgradeScopeResult[];
  readonly installationAuditId: string;
}

interface LegacyServerEvidence {
  readonly admittedRevisions: ReadonlySet<string>;
  readonly writeEffect: 'none' | 'took-effect' | 'unknown';
  readonly latestDecisionId: string | null;
  readonly latestActor: { readonly kind: ActorRef['kind']; readonly id: string } | null;
}

function inspectLegacyServerPolicyEvidenceInTx(tx: StorageReadTx): LegacyServerEvidence {
  const decisionRows = tx.all<Record<string, unknown>>(
    `SELECT * FROM permission_decisions
     WHERE owner_scope = 'server'
       AND action = 'workspace.configure'
       AND result = 'allow'
       AND json_valid(context_summary_json)
       AND json_extract(context_summary_json, '$.operation') = 'policy.write'
     ORDER BY created_at ASC, decision_id ASC`
  );

  const admittedRevisions = new Set<string>();
  let latestDecisionId: string | null = null;
  let latestActor: { readonly kind: ActorRef['kind']; readonly id: string } | null = null;
  let tookEffect = false;
  let hasUnknown = false;

  for (const row of decisionRows) {
    const decision = readPermissionDecisionRowV1(row);
    const summary = decision.resourceSummary as { readonly policyRevision?: unknown } | null;
    if (
      summary &&
      typeof summary.policyRevision === 'string' &&
      summary.policyRevision.length > 0
    ) {
      admittedRevisions.add(summary.policyRevision);
    }
    latestDecisionId = decision.decisionId;
    const subj = decision.subjectSummary as {
      readonly principal?: { readonly kind?: unknown; readonly id?: unknown };
    } | null;
    if (subj?.principal?.kind === 'human' && typeof subj.principal.id === 'string') {
      latestActor = { kind: 'user', id: subj.principal.id };
    }
    const finishRows = tx.all<Record<string, unknown>>(
      `SELECT * FROM audit_events
       WHERE permission_decision_id = ? AND action = 'policy.write'`,
      decision.decisionId
    );
    if (finishRows.length === 0) {
      // Allow admitted decision without finish audit only if there is no unfinished start audit.
      const startRow = tx.get<{ readonly cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM audit_events
         WHERE action = 'administration.configuration.apply.start'
           AND resource = 'policy:server'`
      );
      if ((startRow?.cnt ?? 0) > 0) {
        hasUnknown = true;
      } else {
        tookEffect = true;
      }
    } else {
      for (const auditRow of finishRows) {
        const event = readAuditEventRowV1(auditRow);
        if (event.outcome === 'succeeded') tookEffect = true;
        else if (event.outcome === 'unknown') hasUnknown = true;
      }
    }
  }

  const startCount =
    tx.get<{ readonly cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM audit_events
       WHERE action = 'administration.configuration.apply.start'
         AND resource = 'policy:server'`
    )?.cnt ?? 0;

  const writeEffect: 'none' | 'took-effect' | 'unknown' = hasUnknown
    ? 'unknown'
    : tookEffect
      ? 'took-effect'
      : decisionRows.length === 0 && startCount === 0
        ? 'none'
        : 'unknown';

  return { admittedRevisions, writeEffect, latestDecisionId, latestActor };
}

function classifyLegacyServerPolicy(
  configPath: string,
  evidence: LegacyServerEvidence
): {
  readonly initInput: PolicyInitInput;
  readonly hasLegacyMediationKey: boolean;
} {
  if (!existsSync(configPath)) {
    throw new OperationError(
      'recovery_required',
      'Server configuration file is missing; cannot convert legacy Server Policy.',
      409
    );
  }
  const rawText = readFileSync(configPath, 'utf8');
  const sourceDigest = `sha256:${sha256Hex(rawText)}`;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseStrictRevisionJsonc(rawText, MAX_LEGACY_CONFIG_BYTES, 'config/server.jsonc');
    OpenKitConfigSchema.parse(parsed);
  } catch (error) {
    throw new OperationError(
      'recovery_required',
      'Legacy config/server.jsonc is unreadable or invalid; refusing to substitute defaults.',
      409,
      { cause: error }
    );
  }

  const rawMediation = (parsed.policy as { readonly mediation?: unknown } | undefined)?.mediation;

  if (evidence.writeEffect === 'unknown') {
    throw new OperationError(
      'recovery_required',
      'Legacy Server Policy write history is incomplete or uncertain; refusing conversion.',
      409
    );
  }

  if (rawMediation === undefined) {
    if (evidence.writeEffect === 'none') {
      return {
        hasLegacyMediationKey: false,
        initInput: {
          origin: 'shipped-defaults',
          sourceFormat: 'legacy-server-jsonc-v1',
          sourceDigest,
          sourceReason:
            'Verified untouched legacy Server installation with no prior Policy writes.',
          document: EMPTY_POLICY_DOCUMENT,
          auditAction: 'policy.upgrade-convert',
        },
      };
    }
    return {
      hasLegacyMediationKey: false,
      initInput: {
        origin: 'admitted-import',
        sourceFormat: 'legacy-server-jsonc-v1',
        sourceDigest,
        sourceReason: 'Admitted legacy Server Policy cleared to explicit empty document.',
        sourceActor: evidence.latestActor,
        sourceDecisionId: evidence.latestDecisionId,
        document: EMPTY_POLICY_DOCUMENT,
        auditAction: 'policy.upgrade-convert',
      },
    };
  }

  const checked = checkPolicyDocument(rawMediation);
  if (checked instanceof Error) {
    throw new OperationError(
      'recovery_required',
      'Legacy Server Policy mediation document is invalid; refusing conversion.',
      409,
      { cause: checked }
    );
  }
  const hasActive = checked.statements.some((s) => s.state !== 'inactive');
  if (hasActive) {
    const digest = policyDigest(checked);
    if (!evidence.admittedRevisions.has(digest)) {
      throw new OperationError(
        'recovery_required',
        'Legacy Server Policy contains active statements without admitted policy.write evidence; refusing conversion.',
        409
      );
    }
  }

  return {
    hasLegacyMediationKey: true,
    initInput: {
      origin: 'admitted-import',
      sourceFormat: 'legacy-server-jsonc-v1',
      sourceDigest,
      sourceReason: 'Imported verified legacy Server Policy from config/server.jsonc.',
      sourceActor: evidence.latestActor,
      sourceDecisionId: evidence.latestDecisionId,
      document: checked,
      auditAction: 'policy.upgrade-convert',
    },
  };
}

function classifyLegacyWorkspacePolicy(
  workspaceId: string,
  configPath: string
): {
  readonly initInput: PolicyInitInput;
  readonly hasLegacyMediationKey: boolean;
} {
  if (!existsSync(configPath)) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${workspaceId} config/workspace.jsonc is missing; refusing conversion.`,
      409
    );
  }
  const rawText = readFileSync(configPath, 'utf8');
  const sourceDigest = `sha256:${sha256Hex(rawText)}`;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseStrictRevisionJsonc(
      rawText,
      MAX_LEGACY_CONFIG_BYTES,
      `workspaces/${workspaceId}/config/workspace.jsonc`
    );
    WorkspaceConfigSchema.parse(parsed);
  } catch (error) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${workspaceId} config/workspace.jsonc is unreadable or invalid; refusing conversion.`,
      409,
      { cause: error }
    );
  }

  const workspaceObj = parsed.workspace as { readonly policy?: { readonly mediation?: unknown } };
  const rawMediation = workspaceObj?.policy?.mediation;
  if (rawMediation === undefined) {
    return {
      hasLegacyMediationKey: false,
      initInput: {
        origin: 'shipped-defaults',
        sourceFormat: 'legacy-workspace-jsonc-v1',
        sourceDigest,
        sourceReason: `Verified untouched Workspace ${workspaceId} with no authored Policy.`,
        document: EMPTY_POLICY_DOCUMENT,
        auditAction: 'policy.upgrade-convert',
      },
    };
  }
  const checked = checkWorkspacePolicyDocument(workspaceId, rawMediation);
  if (checked instanceof Error) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${workspaceId} Policy is invalid; refusing conversion.`,
      409,
      { cause: checked }
    );
  }
  return {
    hasLegacyMediationKey: true,
    initInput: {
      origin: 'admitted-import',
      sourceFormat: 'legacy-workspace-jsonc-v1',
      sourceDigest,
      sourceReason: `Imported verified Workspace ${workspaceId} Policy from config/workspace.jsonc.`,
      sourceActor: null,
      sourceDecisionId: null,
      document: checked,
      auditAction: 'policy.upgrade-convert',
    },
  };
}

function retireLegacyJsoncMediation(configPath: string, path: readonly string[]): boolean {
  const before = readFileSync(configPath, 'utf8');
  const edits = modify(before, [...path], undefined, { formattingOptions: JSONC_FORMATTING });
  const after = applyEdits(before, edits);
  if (after === before) return false;
  writeFileAtomic(configPath, after);
  return true;
}

/**
 * Converts one Core or Workspace database scope inside an active stopped/staged write transaction.
 * Idempotent on interrupted restart when the committed initial revision matches the exact verified
 * source identity; fails closed on altered or conflicting source.
 */
export function convertScopePolicyInTx(
  tx: StorageWriteTx,
  input: {
    readonly scope: RevisionScope;
    readonly initInput: PolicyInitInput;
    readonly retireLegacyFile?:
      | { readonly path: string; readonly jsonPath: readonly string[] }
      | undefined;
  }
): PolicyUpgradeScopeResult {
  const { scope, initInput, retireLegacyFile } = input;
  const expectedDoc: PolicyDocumentV1 =
    initInput.origin === 'shipped-defaults'
      ? (initInput.document ?? EMPTY_POLICY_DOCUMENT)
      : initInput.document;
  const expectedDigest = policyDigest(expectedDoc);
  const expectedSourceId = buildPolicyInitialSourceIdentity({
    scope,
    sourceFormat: initInput.sourceFormat,
    sourceDigest: initInput.sourceDigest,
  });

  const headId = readPolicyHeadIdInTx(tx, scope);
  const initial = readInitialPolicyRevisionInTx(tx, scope);
  if (initial) {
    if (!headId) {
      throw new OperationError(
        'recovery_required',
        'Committed initial Policy revision is missing its head pointer.',
        409
      );
    }
    const matches =
      initial.origin === initInput.origin &&
      initial.contentDigest === expectedDigest &&
      initial.initial?.sourceIdentity === expectedSourceId;
    if (!matches) {
      throw new OperationError(
        'conflict',
        'Existing committed Policy conversion does not match the current source; refusing overwrite.',
        409
      );
    }
    const legacySectionRetired = retireLegacyFile
      ? retireLegacyJsoncMediation(retireLegacyFile.path, retireLegacyFile.jsonPath)
      : false;
    return {
      scope,
      origin: initial.origin as 'shipped-defaults' | 'admitted-import',
      revisionId: initial.revisionId,
      contentDigest: initial.contentDigest,
      auditEventId: initial.auditEventId,
      alreadyCommitted: true,
      legacySectionRetired,
    };
  }

  const committed = ensureInitialPolicyRevisionInTx(tx, scope, initInput);
  const legacySectionRetired = retireLegacyFile
    ? retireLegacyJsoncMediation(retireLegacyFile.path, retireLegacyFile.jsonPath)
    : false;

  return {
    scope,
    origin: committed.origin as 'shipped-defaults' | 'admitted-import',
    revisionId: committed.revisionId,
    contentDigest: committed.contentDigest,
    auditEventId: committed.auditEventId,
    alreadyCommitted: false,
    legacySectionRetired,
  };
}

/**
 * Runs the stopped one-time a1 Policy upgrade under exclusive Data Root ownership with a verified
 * backup precondition. Migrates Core and every non-deleted Workspace scope, converts verified
 * legacy Policy documents into immutable SQLite revisions, retires legacy Policy sections from
 * `server.jsonc` / `workspace.jsonc` without losing unrelated bootstrap settings, and supports safe
 * resume after an interrupted run.
 */
export async function runStoppedPolicyUpgrade(
  dataRoot: string,
  options: {
    readonly verifiedBackupId: string;
    readonly retireLegacySections?: boolean | undefined;
  }
): Promise<PolicyUpgradeResult> {
  if (!options.verifiedBackupId || options.verifiedBackupId.trim().length === 0) {
    throw new OperationError(
      'invalid_request',
      'Stopped Policy upgrade requires a verified backup identifier.',
      400
    );
  }
  const retireLegacy = options.retireLegacySections ?? true;

  let lock: ReturnType<typeof acquireDataRootLock>;
  try {
    lock = acquireDataRootLock(dataRoot, { bootId: `policy-upgrade-${randomUUID()}` });
  } catch (error) {
    if (error instanceof DataRootLockError) {
      throw new OperationError(
        'data_root_locked',
        'Stopped Policy upgrade requires Core to be stopped and exclusive Data Root ownership.',
        409,
        { cause: error }
      );
    }
    throw error;
  }

  try {
    const corePath = coreDbPath(dataRoot);
    upgradeRestoreCopy(corePath, 'core');

    const serverConfigPath = join(dataRoot, 'config', 'server.jsonc');
    const coreOutcome = withStagedDatabaseWrite(corePath, 'core', (tx) => {
      const serverAlreadyConverted = readInitialPolicyRevisionInTx(tx, { kind: 'server' });
      let serverResult: PolicyUpgradeScopeResult;
      if (serverAlreadyConverted) {
        const evidence = inspectLegacyServerPolicyEvidenceInTx(tx);
        const rawText = readFileSync(serverConfigPath, 'utf8');
        const parsed = parseStrictRevisionJsonc(
          rawText,
          MAX_LEGACY_CONFIG_BYTES,
          'config/server.jsonc'
        );
        const hasMediation =
          (parsed.policy as { readonly mediation?: unknown } | undefined)?.mediation !== undefined;
        if (!hasMediation && serverAlreadyConverted.origin === 'admitted-import') {
          const headId = readPolicyHeadIdInTx(tx, { kind: 'server' });
          if (!headId) {
            throw new OperationError('recovery_required', 'Server Policy head is missing.', 409);
          }
          serverResult = {
            scope: { kind: 'server' },
            origin: serverAlreadyConverted.origin,
            revisionId: serverAlreadyConverted.revisionId,
            contentDigest: serverAlreadyConverted.contentDigest,
            auditEventId: serverAlreadyConverted.auditEventId,
            alreadyCommitted: true,
            legacySectionRetired: false,
          };
        } else {
          const classified = classifyLegacyServerPolicy(serverConfigPath, evidence);
          serverResult = convertScopePolicyInTx(tx, {
            scope: { kind: 'server' },
            initInput: classified.initInput,
            retireLegacyFile:
              retireLegacy && classified.hasLegacyMediationKey
                ? { path: serverConfigPath, jsonPath: ['policy', 'mediation'] }
                : undefined,
          });
        }
      } else {
        const evidence = inspectLegacyServerPolicyEvidenceInTx(tx);
        const classified = classifyLegacyServerPolicy(serverConfigPath, evidence);
        serverResult = convertScopePolicyInTx(tx, {
          scope: { kind: 'server' },
          initInput: classified.initInput,
          retireLegacyFile:
            retireLegacy && classified.hasLegacyMediationKey
              ? { path: serverConfigPath, jsonPath: ['policy', 'mediation'] }
              : undefined,
        });
      }

      const installationAuditId = readInstallationAuditIdInTx(tx);
      if (!installationAuditId) {
        throw new OperationError(
          'recovery_required',
          'Core installation audit reference is missing after Server Policy conversion.',
          409
        );
      }

      const wsRows = tx.all<{ readonly workspaceId: string; readonly generation: number }>(
        `SELECT workspace_id AS workspaceId, active_db_generation AS generation
         FROM workspace_registry
         WHERE lifecycle_state IN ('active', 'archiving', 'archived')
           AND status <> 'retired'
           AND active_db_generation IS NOT NULL
         ORDER BY workspace_id ASC`
      );
      return { serverResult, installationAuditId, wsRows };
    });

    const workspaceResults: PolicyUpgradeScopeResult[] = [];
    for (const ws of coreOutcome.wsRows) {
      const wsDir = workspaceLiveDir(dataRoot, ws.workspaceId);
      const wsDbPath = workspaceGenerationPath(wsDir, ws.workspaceId, ws.generation);
      const wsConfigPath = join(wsDir, 'config', 'workspace.jsonc');
      upgradeRestoreCopy(wsDbPath, 'workspace');

      const wsScope: RevisionScope = { kind: 'workspace', workspaceId: ws.workspaceId };
      const wsResult = withStagedDatabaseWrite(wsDbPath, 'workspace', (tx) => {
        const wsAlreadyConverted = readInitialPolicyRevisionInTx(tx, wsScope);
        if (wsAlreadyConverted) {
          const rawText = readFileSync(wsConfigPath, 'utf8');
          const parsed = parseStrictRevisionJsonc(
            rawText,
            MAX_LEGACY_CONFIG_BYTES,
            `workspaces/${ws.workspaceId}/config/workspace.jsonc`
          );
          const hasMediation =
            (parsed.workspace as { readonly policy?: { readonly mediation?: unknown } } | undefined)
              ?.policy?.mediation !== undefined;
          if (!hasMediation && wsAlreadyConverted.origin === 'admitted-import') {
            const headId = readPolicyHeadIdInTx(tx, wsScope);
            if (!headId) {
              throw new OperationError(
                'recovery_required',
                `Workspace ${ws.workspaceId} Policy head is missing.`,
                409
              );
            }
            return {
              scope: wsScope,
              origin: wsAlreadyConverted.origin,
              revisionId: wsAlreadyConverted.revisionId,
              contentDigest: wsAlreadyConverted.contentDigest,
              auditEventId: wsAlreadyConverted.auditEventId,
              alreadyCommitted: true,
              legacySectionRetired: false,
            };
          }
        }
        const classified = classifyLegacyWorkspacePolicy(ws.workspaceId, wsConfigPath);
        return convertScopePolicyInTx(tx, {
          scope: wsScope,
          initInput: classified.initInput,
          retireLegacyFile:
            retireLegacy && classified.hasLegacyMediationKey
              ? { path: wsConfigPath, jsonPath: ['workspace', 'policy', 'mediation'] }
              : undefined,
        });
      });
      workspaceResults.push(wsResult);
    }

    return {
      server: coreOutcome.serverResult,
      workspaces: workspaceResults,
      installationAuditId: coreOutcome.installationAuditId,
    };
  } finally {
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    lock.release();
  }
}
