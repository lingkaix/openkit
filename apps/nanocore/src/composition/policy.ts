import { parseWorkspacePolicyDocument } from '@openkit/config-schema';
import {
  PermissionDecisionIdSchema,
  type PolicyDocumentV1,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import type { ConfigurationRevisionService } from '../config/index.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { decodeContinuation, encodeContinuation } from '../evidence-paging.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import {
  isPolicyAdmissionUnavailable,
  readAdmittedPolicyDocumentOffMain,
} from '../policy/admitted-document.js';
import { comparePermissionDecisionRules } from '../policy/decision-rules.js';
import {
  readServerPermissionDecisionsPageOffMain,
  readWorkspacePermissionDecisionOffMain,
  readWorkspacePermissionDecisionsPageOffMain,
} from '../policy/permission-decisions.js';
import { createResourcePolicyOperationImplementations } from '../policy/resource-policy-operations.js';
import { checkResourcePolicyCommandIntentAsync } from '../policy/resource-policy-requests.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { CoreModule, CoreServices } from './core-module.js';

const workspacePermissionCursorSchema = z.tuple([
  z.literal('permission.workspace-list'),
  WorkspaceIdSchema,
  z.string().datetime(),
  PermissionDecisionIdSchema,
]);

const serverPermissionCursorSchema = z.tuple([
  z.literal('permission.server-list'),
  z.string().datetime(),
  PermissionDecisionIdSchema,
]);

function policyReadFailure(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof StorageOperationRefusalError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    throw new OperationError('not_found', 'The retained record could not be read.', 404, {
      cause: error,
    });
  }
  if (error instanceof StoreRecordNotFoundError) {
    throw new OperationError('not_found', error.message, 404, { cause: error });
  }
  throw error;
}

/** Policy: retained permission decision reads, governed Workspace resource Policy, and off-Main authorization evidence. */
export function createPolicyModule(
  services: CoreServices,
  configurationRevisions?: ConfigurationRevisionService
): CoreModule {
  const { dataRoot, runtimeConfig } = services;
  const filesForActor = (actor: Actor, workspaceId: string) =>
    new RuntimeConfigFileService({
      actor: { kind: 'user', id: actor.userId },
      dataRoot,
      userId: actor.userId,
      workspaceIds: [workspaceId],
      runtimeConfigManager: runtimeConfig,
      readRuntimeConfigStatus: () => runtimeConfig.status(),
      releaseWorkerImage: services.releaseWorkerImage,
    }).asyncView();
  const resourcePolicyOps = createResourcePolicyOperationImplementations({
    dataRoot,
    mode: services.mode,
    revisions: configurationRevisions,
    runtimeConfigOperations: {
      manager: runtimeConfig,
      filesForActor,
    },
  });
  return {
    owner: 'Policy',
    commandIntentChecks: {
      'workspace.resource-access-change': (record, actor) =>
        checkResourcePolicyCommandIntentAsync(
          {
            dataRoot,
            mode: services.mode,
            revisions: configurationRevisions,
            manager: runtimeConfig,
            files: filesForActor(actor, record.workspaceId),
          },
          record,
          actor
        ),
    },
    operations: {
      ...resourcePolicyOps,
      'permission.workspace-list': async (input, context) => {
        try {
          const workspaceId = input.workspaceId;
          const position = decodeContinuation(
            input.cursor,
            workspacePermissionCursorSchema,
            ([, scope]) => scope === workspaceId
          );
          const { decisions, more } = await readWorkspacePermissionDecisionsPageOffMain(
            dataRoot,
            workspaceId,
            context.caller,
            {
              ...(position ? { after: { createdAt: position[2], decisionId: position[3] } } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
            }
          );
          const permissionDecisions = decisions.map(
            ({ evaluatedRules: _evaluatedRules, ...decision }) => ({
              ...decision,
              ownerScope: 'workspace' as const,
              workspaceId,
            })
          );
          const last = permissionDecisions.at(-1);
          return {
            workspaceId,
            permissionDecisions,
            nextCursor:
              last && more
                ? encodeContinuation([
                    'permission.workspace-list',
                    workspaceId,
                    last.createdAt,
                    last.decisionId,
                  ])
                : null,
          };
        } catch (error) {
          policyReadFailure(error);
        }
      },
      'permission.decision-read': async ({ workspaceId, decisionId }, { caller }) => {
        try {
          const decision = await readWorkspacePermissionDecisionOffMain(
            dataRoot,
            workspaceId,
            decisionId,
            caller
          );
          if (!decision)
            throw new OperationError('not_found', 'The permission decision was not found.', 404);
          const { evaluatedRules: _evaluatedRules, ...publicDecision } = decision;
          const permissionDecision = {
            ...publicDecision,
            ownerScope: 'workspace' as const,
            workspaceId,
          };
          // Everybody else gets the recorded decision as the list gives it. Only a current
          // administrator credential gets the comparison with the present Policy.
          if (caller.kind !== 'user' || !caller.isDeploymentAdministrator)
            return { workspaceId, permissionDecision };
          const snapshot = runtimeConfig.current();
          let server: PolicyDocumentV1 | null;
          if (configurationRevisions) {
            server = await configurationRevisions
              .readHead<PolicyDocumentV1>(dataRoot, 'policy', { kind: 'server' }, caller)
              .then((res) => res.revision.document)
              .catch(async (error: unknown) => {
                if (isPolicyAdmissionUnavailable(error)) return null;
                return await readAdmittedPolicyDocumentOffMain(
                  dataRoot,
                  snapshot.openKitConfig.policy?.mediation
                ).catch((inner: unknown) => {
                  if (isPolicyAdmissionUnavailable(inner)) return null;
                  throw inner;
                });
              });
          } else {
            server = await readAdmittedPolicyDocumentOffMain(
              dataRoot,
              snapshot.openKitConfig.policy?.mediation
            ).catch((error: unknown) => {
              if (isPolicyAdmissionUnavailable(error)) return null;
              throw error;
            });
          }
          let workspace: PolicyDocumentV1 | null;
          if (configurationRevisions) {
            workspace = await configurationRevisions
              .readHead<PolicyDocumentV1>(
                dataRoot,
                'policy',
                { kind: 'workspace', workspaceId },
                caller
              )
              .then((res) => res.revision.document)
              .catch(() => {
                const configuredWorkspace = findWorkspaceConfig(snapshot, workspaceId)?.config
                  .workspace.policy?.mediation;
                if (configuredWorkspace === undefined) return EMPTY_POLICY_DOCUMENT;
                try {
                  return parseWorkspacePolicyDocument(workspaceId, configuredWorkspace);
                } catch {
                  return null;
                }
              });
          } else {
            const configuredWorkspace = findWorkspaceConfig(snapshot, workspaceId)?.config.workspace
              .policy?.mediation;
            if (configuredWorkspace === undefined) {
              workspace = EMPTY_POLICY_DOCUMENT;
            } else {
              try {
                workspace = parseWorkspacePolicyDocument(workspaceId, configuredWorkspace);
              } catch {
                workspace = null;
              }
            }
          }
          const compared = comparePermissionDecisionRules(decision, { server, workspace });
          return {
            workspaceId,
            permissionDecision,
            rules: compared.rules,
            ...(compared.rulesTruncated === undefined
              ? {}
              : { rulesTruncated: compared.rulesTruncated }),
          };
        } catch (error) {
          policyReadFailure(error);
        }
      },
      'permission.server-list': async (input, context) => {
        try {
          const position = decodeContinuation(input.cursor, serverPermissionCursorSchema);
          const { decisions, more } = await readServerPermissionDecisionsPageOffMain(
            dataRoot,
            context.caller,
            {
              ...(position ? { after: { createdAt: position[1], decisionId: position[2] } } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
            }
          );
          const permissionDecisions = decisions.map(
            ({ evaluatedRules: _evaluatedRules, ...decision }) => ({
              ...decision,
              ownerScope: 'server' as const,
              workspaceId: null,
            })
          );
          const last = permissionDecisions.at(-1);
          return {
            permissionDecisions,
            nextCursor:
              last && more
                ? encodeContinuation(['permission.server-list', last.createdAt, last.decisionId])
                : null,
          };
        } catch (error) {
          policyReadFailure(error);
        }
      },
    },
  };
}
