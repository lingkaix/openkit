import { CATALOG_OPERATION_DEFINITIONS, sameConfigReadSet } from '@openkit/app-api-schemas';
import { type ResourceCatalogDocument, ResourceCatalogIdSchema } from '@openkit/config-schema';
import { z } from 'zod';
import { publishedErrorMessage } from '../api-errors.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import { refreshWorkspaceSupplyCatalogFromS2Storage } from '../config/config-operation-implementations.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import {
  currentAccessTokenActor,
  isWorkspaceOperationAuthorized,
} from '../policy/operation-authorizer.js';
import { toStoragePolicyActor } from '../policy/permission-decisions.js';
import { isPersonActionGrantEligible } from '../runtime/team-tool-credentials.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { isActionMcpCapabilityId } from '../vault/server-mcp-authority.js';
import { getGrantedReferenceOffMain, getVaultGrantOffMain } from '../vault/vault-storage.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { readSupplyPolicy } from './connector-review.js';
import {
  CatalogConflictError,
  CatalogContentUnavailableError,
  CatalogForbiddenError,
  CatalogInputError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  CatalogRetentionError,
  type CatalogTreeFile,
  catalogTargetKey,
  McpBindingValidationError,
  mcpEntries,
  pluginEntries,
  projectMcpPersonActionsSummary,
  publicSkillCandidate,
  publicSkillVersion,
  validateCatalogTree,
} from './resource-catalog.js';
import {
  readSkillCandidateArtifact,
  requireSkillCandidateArtifactAccess,
  SkillCandidateArtifactError,
  type SkillCandidateArtifactSelection,
} from './skill-candidate-artifact.js';
import {
  acquireRemoteEcosystemSkill,
  checkEcosystemSkillUpdate,
} from './skill-ecosystem-source.js';
import { SkillSourceInputError } from './skill-source.js';
import {
  ARTIFACT_EVIDENCE_PREFIX,
  artifactEvidence,
  createMcpOffMain,
  decideSkillCandidateOffMain,
  diffWorkspaceSkillVersionsOffMain,
  findSkillCandidateDecideReplayOffMain,
  findSkillCandidateSubmitReplayOffMain,
  findSkillCandidateWithdrawReplayOffMain,
  findSkillImportReplayOffMain,
  importPluginOffMain,
  importSkillOffMain,
  pinSkillOffMain,
  purgeSkillOffMain,
  readWorkspaceCatalogOffMain,
  readWorkspaceSkillContentOffMain,
  readWorkspaceSkillVersionOffMain,
  removeMcpOffMain,
  removeSkillOffMain,
  type SupplyCommandSender,
  selectMcpOffMain,
  selectSkillOffMain,
  stageMcpVersionOffMain,
  submitSkillCandidateOffMain,
  updateMcpBindingOffMain,
  withdrawSkillCandidateOffMain,
} from './supply-storage.js';

/** Gives for one Workspace the Agents that use a tool server by default. */
export type ToolServerUsers = (
  workspaceId: string
) => (serverId: string) => { agentId: string; name: string }[];

/** Narrow dependencies needed by Workspace resource catalog operations. */
export interface SupplyOperationDependencies {
  readonly dataRoot: string;
  readonly runtimeConfig?:
    | (Pick<RuntimeConfigManager, 'current' | 'matchesWorkspaceMcpEntry'> &
        Partial<
          Pick<
            RuntimeConfigManager,
            'publishCommittedConfigRevision' | 'invalidateWorkspaceMcpCatalog'
          >
        >)
    | undefined;
  readonly vaultUnlockState?: VaultUnlockState | undefined;
  /** Without it, the catalog does not say who uses a server. */
  readonly toolServerUsers?: ToolServerUsers | undefined;
}

/** Carry the actual credential and its Audit attribution through the same command. */
export function commandSender(context: AdmittedOperationContext): SupplyCommandSender {
  const actor = publicOperationActor(context);
  const authentication = context.authentication ?? auditAuthenticationFromActor(actor);
  return {
    actor: context.actorRef,
    policyActor: toStoragePolicyActor(actor),
    ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
    ...(authentication ? { authentication } : {}),
  };
}

/** Joins catalog definitions to immutable supply and off-Main Workspace storage operations. */
export function createCatalogOperationImplementations(dependencies: SupplyOperationDependencies) {
  const { dataRoot, runtimeConfig, toolServerUsers, vaultUnlockState } = dependencies;
  const afterMutation = async (workspaceId: string, signal?: AbortSignal) => {
    if (runtimeConfig?.publishCommittedConfigRevision) {
      await refreshWorkspaceSupplyCatalogFromS2Storage(
        dataRoot,
        workspaceId,
        { publishCommittedConfigRevision: runtimeConfig.publishCommittedConfigRevision },
        { signal }
      );
    }
  };

  /** Reports actual activation once the revision and its required Audit have settled. */
  const activateSavedMcpCatalog = async (
    workspaceId: string,
    entryId: string,
    saved: ResourceCatalogDocument,
    signal?: AbortSignal
  ) => {
    let reloadStatus: 'superseded' | 'unknown' = 'unknown';
    let cause: unknown;
    if (runtimeConfig?.publishCommittedConfigRevision) {
      try {
        await refreshWorkspaceSupplyCatalogFromS2Storage(
          dataRoot,
          workspaceId,
          { publishCommittedConfigRevision: runtimeConfig.publishCommittedConfigRevision },
          { signal }
        );
        const confirmed = runtimeConfig.matchesWorkspaceMcpEntry(workspaceId, entryId, saved);
        if (confirmed === true) return;
        if (confirmed === false) {
          reloadStatus = 'superseded';
        } else {
          runtimeConfig.invalidateWorkspaceMcpCatalog?.(workspaceId);
        }
      } catch (error) {
        cause = error;
        runtimeConfig.invalidateWorkspaceMcpCatalog?.(workspaceId);
      }
    }
    throw new OperationError(
      reloadStatus === 'unknown'
        ? 'mcp_config_saved_activation_unknown'
        : 'mcp_config_saved_activation_failed',
      'The MCP catalog revision is saved and its Audit was acknowledged. Inspect runtime status before retrying activation.',
      409,
      {
        cause,
        details: {
          savedRevision: saved.revision,
          auditAcknowledged: true,
          reloadStatus,
          activeRuntimeVersion: runtimeConfig?.current().version ?? null,
        },
      }
    );
  };

  const revalidate = (
    workspaceId: string,
    operation:
      | 'catalog.skill-candidate-submit'
      | 'catalog.skill-candidate-decide'
      | 'catalog.skill-candidate-withdraw'
      | 'catalog.skill-update-check',
    context: AdmittedOperationContext
  ) => {
    if (
      !isWorkspaceOperationAuthorized({ dataRoot }, publicOperationActor(context), workspaceId, {
        mutating: operation !== 'catalog.skill-update-check',
        policyOperation: CATALOG_OPERATION_DEFINITIONS[operation].policyOperation,
      })
    ) {
      throw new CatalogForbiddenError('Current Skill command authority is unavailable.');
    }
  };

  const requireAuthenticatedIntegration = (context: AdmittedOperationContext) => {
    if (context.actorRef.kind !== 'integration') return;
    const actor = publicOperationActor(context);
    if (
      actor.kind !== 'token' ||
      !actor.tokenId ||
      context.authentication?.credentialKind !== 'token' ||
      context.authentication.credentialId !== actor.tokenId
    ) {
      throw new CatalogForbiddenError('Skill submission requires its authenticated client.');
    }
    const principal = currentAccessTokenActor({ dataRoot }, actor);
    if (
      principal.kind !== 'integration' ||
      principal.id !== context.actorRef.id ||
      principal.responsibleUserId !== context.actorRef.responsibleUserId
    ) {
      throw new CatalogForbiddenError('Skill submission requires its authenticated client.');
    }
  };

  const checkArtifactAccess = async (
    selection: SkillCandidateArtifactSelection,
    context: AdmittedOperationContext
  ) => {
    await requireSkillCandidateArtifactAccess({
      dataRoot,
      caller: context.caller,
      actor: publicOperationActor(context),
      selection,
      destination: 'workspace-skill',
      ...(runtimeConfig ? { runtimeConfig } : {}),
      entry: context,
      ...(context.signal ? { signal: context.signal } : {}),
    });
  };

  const checkCandidateEvidenceAccess = async (
    workspaceId: string,
    evidenceRefs: readonly string[],
    context: AdmittedOperationContext
  ) => {
    for (const ref of evidenceRefs.filter((value) => value.startsWith(ARTIFACT_EVIDENCE_PREFIX))) {
      let selection: SkillCandidateArtifactSelection;
      try {
        selection = JSON.parse(
          ref.slice(ARTIFACT_EVIDENCE_PREFIX.length)
        ) as SkillCandidateArtifactSelection;
      } catch (cause) {
        throw new SkillCandidateArtifactError('source_unavailable', { cause });
      }
      if (
        !selection ||
        selection.workspaceId !== workspaceId ||
        typeof selection.artifactId !== 'string' ||
        !selection.artifactId ||
        !Number.isSafeInteger(selection.version) ||
        selection.version < 1 ||
        typeof selection.contentDigest !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(selection.contentDigest)
      ) {
        throw new SkillCandidateArtifactError('source_unavailable');
      }
      await checkArtifactAccess(selection, context);
    }
  };

  return {
    'catalog.read': async (input, context) => {
      try {
        const catalog = await readWorkspaceCatalogOffMain(
          dataRoot,
          input.workspaceId,
          context.caller,
          context.signal
        );
        return summarizeCatalog(catalog, toolServerUsers?.(input.workspaceId));
      } catch (error) {
        catalogFailure(error, 'catalog_read_failed');
      }
    },
    'catalog.skill-list': async (input, context) => {
      try {
        const catalog = await readWorkspaceCatalogOffMain(
          dataRoot,
          input.workspaceId,
          context.caller,
          context.signal,
          { confirmedTargetKinds: ['skill'] }
        );
        return { items: catalog.skills.entries };
      } catch (error) {
        catalogFailure(error, 'skill_catalog_list_failed');
      }
    },
    'catalog.skill-version-list': async (input, context) => {
      try {
        const confirmedTargetKeys = ResourceCatalogIdSchema.safeParse(input.skillId).success
          ? [catalogTargetKey({ targetKind: 'skill', targetId: input.skillId })]
          : [];
        const catalog = await readWorkspaceCatalogOffMain(
          dataRoot,
          input.workspaceId,
          context.caller,
          context.signal,
          { confirmedTargetKeys }
        );
        if (!catalog.skills.entries.some((entry) => entry.id === input.skillId)) {
          throw new CatalogNotFoundError('Skill not found.');
        }
        return {
          items: catalog.skills.versions
            .filter((version) => version.entryId === input.skillId)
            .map(publicSkillVersion),
        };
      } catch (error) {
        catalogFailure(error, 'skill_version_list_failed');
      }
    },
    'catalog.skill-version-read': async (input, context) => {
      try {
        const version = await readWorkspaceSkillVersionOffMain(dataRoot, {
          caller: context.caller,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          signal: context.signal,
        });
        return { version: publicSkillVersion(version) };
      } catch (error) {
        catalogFailure(error, 'skill_version_read_failed');
      }
    },
    'catalog.skill-update-check': async (input, context) => {
      try {
        revalidate(input.workspaceId, 'catalog.skill-update-check', context);
        const version = await readWorkspaceSkillVersionOffMain(dataRoot, {
          caller: context.caller,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          signal: context.signal,
        });
        const result = await checkEcosystemSkillUpdate(version);
        await context.recheckAdmission?.();
        revalidate(input.workspaceId, 'catalog.skill-update-check', context);
        return result;
      } catch (error) {
        catalogFailure(error, 'skill_update_check_failed');
      }
    },
    'catalog.skill-content-read': async (input, context) => {
      try {
        return await readWorkspaceSkillContentOffMain(dataRoot, {
          caller: context.caller,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
          path: input.path,
          signal: context.signal,
        });
      } catch (error) {
        catalogFailure(error, 'skill_content_read_failed');
      }
    },
    'catalog.skill-diff': async (input, context) => {
      try {
        return await diffWorkspaceSkillVersionsOffMain(dataRoot, {
          caller: context.caller,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          baseDigest: input.baseDigest,
          candidateDigest: input.candidateDigest,
          signal: context.signal,
        });
      } catch (error) {
        catalogFailure(error, 'skill_diff_failed');
      }
    },
    'catalog.skill-remove': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await removeSkillOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) await afterMutation(input.workspaceId, context.signal);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'skill_remove_failed');
      }
    },
    'catalog.skill-purge': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await purgeSkillOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) await afterMutation(input.workspaceId, context.signal);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'skill_purge_failed');
      }
    },
    'catalog.skill-import': async (input, context) => {
      try {
        const sender = commandSender(context);
        if (input.source !== undefined) {
          // Classify live receipts, retained completion Audits, and interrupted admissions before
          // revision checks or upstream acquisition.
          const replay = await findSkillImportReplayOffMain(dataRoot, {
            caller: context.caller,
            sender,
            publicInput: input,
            signal: context.signal,
          });
          if (replay !== null) {
            return replay.value;
          }
          await context.recheckAdmission?.();
          const currentCatalog = await readWorkspaceCatalogOffMain(
            dataRoot,
            input.workspaceId,
            context.caller,
            context.signal,
            input.id === undefined
              ? { confirmedTargetKinds: ['skill'] }
              : {
                  confirmedTargetKeys: [
                    catalogTargetKey({ targetKind: 'skill', targetId: input.id }),
                  ],
                }
          );
          if (!sameConfigReadSet(currentCatalog.readSet, input.expectedReadSet)) {
            throw new CatalogConflictError();
          }
          const acquired = await acquireRemoteEcosystemSkill({
            source: input.source,
            sourceSubpath: input.sourceSubpath,
            sourceSkillName: input.sourceSkillName,
          });
          await context.recheckAdmission?.();
          const { value, replayed } = await importSkillOffMain(dataRoot, {
            caller: context.caller,
            sender,
            publicInput: input,
            tree: acquired.tree,
            sourceLocator: acquired.sourceLocator,
            sourceCommit: acquired.sourceCommit,
            sourceSubpath: acquired.sourceSubpath,
            onAfterAdmit: async () => {
              await context.recheckAdmission?.();
            },
            signal: context.signal,
          });
          if (!replayed) await afterMutation(input.workspaceId, context.signal);
          return value;
        }
        await context.recheckAdmission?.();
        const { value, replayed } = await importSkillOffMain(dataRoot, {
          caller: context.caller,
          sender,
          publicInput: input,
          tree: catalogTree(input.tree!),
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) await afterMutation(input.workspaceId, context.signal);
        return value;
      } catch (error) {
        catalogFailure(error, 'skill_import_failed');
      }
    },
    'catalog.skill-candidate-submit': async (input, context) => {
      try {
        revalidate(input.workspaceId, 'catalog.skill-candidate-submit', context);
        requireAuthenticatedIntegration(context);
        const actor = publicOperationActor(context);
        const sender = commandSender(context);
        let tree: readonly CatalogTreeFile[];
        let producer: { readonly kind: 'user' | 'agent' | 'system'; readonly id: string };
        let uploadedSourceId: string | null = null;
        let evidenceRefs: string[] = [];
        let auditLineage:
          | { readonly threadId: string; readonly turnId: string; readonly agentId: string | null }
          | undefined;
        if (input.artifact !== undefined) {
          const replay = await findSkillCandidateSubmitReplayOffMain(dataRoot, {
            caller: context.caller,
            sender,
            command: input,
            signal: context.signal,
          });
          if (replay !== null) {
            await context.recheckAdmission?.();
            revalidate(input.workspaceId, 'catalog.skill-candidate-submit', context);
            await checkArtifactAccess(
              { workspaceId: input.workspaceId, ...input.artifact },
              context
            );
            return replay.value;
          }
          await checkArtifactAccess({ workspaceId: input.workspaceId, ...input.artifact }, context);
          const admitted = await readSkillCandidateArtifact({
            dataRoot,
            caller: context.caller,
            actor,
            selection: { workspaceId: input.workspaceId, ...input.artifact },
            destination: 'workspace-skill',
            ...(runtimeConfig ? { runtimeConfig } : {}),
            entry: context,
            ...(context.signal ? { signal: context.signal } : {}),
          });
          const admittedProducer = admitted.producer;
          if (
            !admittedProducer ||
            (admittedProducer.kind !== 'agent' &&
              admittedProducer.kind !== 'user' &&
              admittedProducer.kind !== 'system')
          ) {
            throw new SkillCandidateArtifactError('source_unavailable');
          }
          const reference = artifactEvidence(admitted.source);
          tree = admitted.tree;
          producer = { kind: admittedProducer.kind, id: admittedProducer.id };
          uploadedSourceId = reference;
          evidenceRefs = [
            reference,
            ...(admitted.producingTurn ? [`turn:${JSON.stringify(admitted.producingTurn)}`] : []),
          ];
          if (admitted.producingTurn) {
            auditLineage = {
              threadId: admitted.producingTurn.threadId,
              turnId: admitted.producingTurn.turnId,
              agentId: admitted.producingTurn.agentId,
            };
          }
        } else {
          tree = catalogTree(input.tree!);
          validateCatalogTree(tree);
          producer = { kind: 'user', id: actor.userId };
        }
        await context.recheckAdmission?.();
        revalidate(input.workspaceId, 'catalog.skill-candidate-submit', context);
        const { value, replayed } = await submitSkillCandidateOffMain(dataRoot, {
          caller: context.caller,
          sender,
          command: input,
          tree,
          producer,
          uploadedSourceId,
          evidenceRefs,
          auditLineage,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
            revalidate(input.workspaceId, 'catalog.skill-candidate-submit', context);
            if (input.artifact !== undefined) {
              await checkArtifactAccess(
                { workspaceId: input.workspaceId, ...input.artifact },
                context
              );
            }
          },
          signal: context.signal,
        });
        if (!replayed) await afterMutation(input.workspaceId, context.signal);
        await context.recheckAdmission?.();
        revalidate(input.workspaceId, 'catalog.skill-candidate-submit', context);
        if (input.artifact !== undefined) {
          await checkArtifactAccess({ workspaceId: input.workspaceId, ...input.artifact }, context);
        }
        return value;
      } catch (error) {
        catalogFailure(error, 'skill_candidate_failed');
      }
    },
    'catalog.skill-candidate-decide': async (input, context) => {
      try {
        revalidate(input.workspaceId, 'catalog.skill-candidate-decide', context);
        const sender = commandSender(context);
        const replay = await findSkillCandidateDecideReplayOffMain(dataRoot, {
          caller: context.caller,
          sender,
          command: input,
          signal: context.signal,
        });
        if (replay !== null) {
          await context.recheckAdmission?.();
          revalidate(input.workspaceId, 'catalog.skill-candidate-decide', context);
          await checkCandidateEvidenceAccess(input.workspaceId, replay.value.evidenceRefs, context);
          return { revision: replay.value.revision };
        }
        const beforeCatalog = await readWorkspaceCatalogOffMain(
          dataRoot,
          input.workspaceId,
          context.caller,
          context.signal,
          {
            confirmedTargetKeys: [
              catalogTargetKey({ targetKind: 'skill-candidate', targetId: input.candidateId }),
            ],
          }
        );
        const beforeCandidate = beforeCatalog.skills.candidates.find(
          (item) => item.id === input.candidateId
        );
        if (!beforeCandidate) throw new CatalogNotFoundError('Skill candidate not found.');
        await checkCandidateEvidenceAccess(
          input.workspaceId,
          beforeCandidate.evidenceRefs,
          context
        );
        await context.recheckAdmission?.();
        const { value, replayed } = await decideSkillCandidateOffMain(dataRoot, {
          caller: context.caller,
          sender,
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
            revalidate(input.workspaceId, 'catalog.skill-candidate-decide', context);
            await checkCandidateEvidenceAccess(
              input.workspaceId,
              beforeCandidate.evidenceRefs,
              context
            );
          },
          signal: context.signal,
        });
        if (!replayed) await afterMutation(input.workspaceId, context.signal);
        await checkCandidateEvidenceAccess(input.workspaceId, value.evidenceRefs, context);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'skill_candidate_decision_failed');
      }
    },
    'catalog.skill-candidate-withdraw': async (input, context) => {
      try {
        revalidate(input.workspaceId, 'catalog.skill-candidate-withdraw', context);
        const actor = publicOperationActor(context);
        const sender = commandSender(context);
        const configurationOwner = isWorkspaceOperationAuthorized(
          { dataRoot },
          actor,
          input.workspaceId,
          { mutating: true, policyOperation: 'workspace.configure' }
        );
        const replay = await findSkillCandidateWithdrawReplayOffMain(dataRoot, {
          caller: context.caller,
          sender,
          command: input,
          configurationOwner,
          signal: context.signal,
        });
        if (replay !== null) {
          await context.recheckAdmission?.();
          revalidate(input.workspaceId, 'catalog.skill-candidate-withdraw', context);
          await checkCandidateEvidenceAccess(input.workspaceId, replay.value.evidenceRefs, context);
          return { revision: replay.value.revision };
        }
        const beforeCatalog = await readWorkspaceCatalogOffMain(
          dataRoot,
          input.workspaceId,
          context.caller,
          context.signal,
          {
            confirmedTargetKeys: [
              catalogTargetKey({ targetKind: 'skill-candidate', targetId: input.candidateId }),
            ],
          }
        );
        const beforeCandidate = beforeCatalog.skills.candidates.find(
          (item) => item.id === input.candidateId
        );
        if (!beforeCandidate) throw new CatalogNotFoundError('Skill candidate not found.');
        await checkCandidateEvidenceAccess(
          input.workspaceId,
          beforeCandidate.evidenceRefs,
          context
        );
        await context.recheckAdmission?.();
        const { value, replayed } = await withdrawSkillCandidateOffMain(dataRoot, {
          caller: context.caller,
          sender,
          command: input,
          configurationOwner,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
            revalidate(input.workspaceId, 'catalog.skill-candidate-withdraw', context);
            if (
              beforeCandidate.submitter?.id !== actor.userId &&
              !isWorkspaceOperationAuthorized({ dataRoot }, actor, input.workspaceId, {
                mutating: true,
                policyOperation: 'workspace.configure',
              })
            ) {
              throw new CatalogForbiddenError('Current Skill command authority is unavailable.');
            }
            await checkCandidateEvidenceAccess(
              input.workspaceId,
              beforeCandidate.evidenceRefs,
              context
            );
          },
          signal: context.signal,
        });
        if (!replayed) await afterMutation(input.workspaceId, context.signal);
        await checkCandidateEvidenceAccess(input.workspaceId, value.evidenceRefs, context);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'skill_candidate_withdraw_failed');
      }
    },
    'catalog.skill-select': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await selectSkillOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) await afterMutation(input.workspaceId, context.signal);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'skill_select_failed');
      }
    },
    'catalog.skill-pin': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await pinSkillOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) await afterMutation(input.workspaceId, context.signal);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'skill_pin_failed');
      }
    },
    'catalog.mcp-list': async (input, context) => {
      try {
        const catalog = await readWorkspaceCatalogOffMain(
          dataRoot,
          input.workspaceId,
          context.caller,
          context.signal,
          { confirmedTargetKinds: ['mcp'] }
        );
        return { items: mcpEntries(catalog) };
      } catch (error) {
        catalogFailure(error, 'mcp_catalog_list_failed');
      }
    },
    'catalog.mcp-create': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await createMcpOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) {
          await activateSavedMcpCatalog(
            input.workspaceId,
            value.entry.id,
            value.catalog,
            context.signal
          );
        }
        return {
          entry: value.entry,
          revision: value.revision,
          versionDigest: value.versionDigest,
        };
      } catch (error) {
        catalogFailure(error, 'mcp_create_failed');
      }
    },
    'catalog.mcp-stage-version': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await stageMcpVersionOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) {
          await afterMutation(input.workspaceId, context.signal);
        }
        return {
          entry: value.entry,
          revision: value.revision,
          versionDigest: value.versionDigest,
        };
      } catch (error) {
        catalogFailure(error, 'mcp_create_failed');
      }
    },
    'catalog.mcp-remove': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await removeMcpOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) {
          await activateSavedMcpCatalog(
            input.workspaceId,
            input.mcpId,
            value.catalog,
            context.signal
          );
        }
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'mcp_remove_failed');
      }
    },
    'catalog.mcp-select': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await selectMcpOffMain(dataRoot, {
          reviewPolicy: readSupplyPolicy,
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) {
          await activateSavedMcpCatalog(
            input.workspaceId,
            input.mcpId,
            value.catalog,
            context.signal
          );
        }
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'mcp_select_failed');
      }
    },
    'catalog.mcp-binding': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const currentCatalog = await readWorkspaceCatalogOffMain(
          dataRoot,
          input.workspaceId,
          context.caller,
          context.signal,
          { confirmedTargetKeys: [catalogTargetKey({ targetKind: 'mcp', targetId: input.mcpId })] }
        );
        const existingBinding = currentCatalog.mcp.bindings.find(
          (item) => item.entryId === input.mcpId
        );
        const entry = currentCatalog.mcp.entries.find((item) => item.id === input.mcpId);
        const version = currentCatalog.mcp.versions.find(
          (item) => item.entryId === input.mcpId && item.digest === entry?.currentVersionDigest
        );
        const workerBindings =
          input.credentialBindings ?? existingBinding?.credentialBindings ?? [];
        const vaultOwner = { ownerScope: 'workspace' as const, workspaceId: input.workspaceId };
        for (const binding of workerBindings) {
          const grant = await getVaultGrantOffMain(dataRoot, vaultOwner, binding.vaultGrantId);
          if (grant && isActionMcpCapabilityId(grant.targetCapabilityId)) {
            throw new OperationError(
              'invalid_request',
              'A person Action MCP grant cannot be used in Worker credentialBindings.',
              400
            );
          }
        }
        const effectivePersonActions =
          input.personActions === null
            ? undefined
            : input.personActions === undefined
              ? existingBinding?.personActions
              : input.personActions;
        if (effectivePersonActions && effectivePersonActions.credentialBindings.length > 0) {
          if (!version || version.declaration.kind !== 'http') {
            throw new CatalogInputError(
              'Person Actions require an active HTTP MCP server declaration.'
            );
          }
          const backend = vaultUnlockState?.backend();
          if (vaultUnlockState && (!backend || backend.health().state !== 'available')) {
            throw new OperationError(
              'vault_backend_not_available',
              'Vault backend is not available.',
              423
            );
          }
          for (const binding of effectivePersonActions.credentialBindings) {
            const grant = await getVaultGrantOffMain(dataRoot, vaultOwner, binding.vaultGrantId);
            const reference = grant && (await getGrantedReferenceOffMain(dataRoot, grant));
            if (
              !grant ||
              !reference ||
              !isPersonActionGrantEligible(
                {
                  scope: { kind: 'workspace', workspaceId: input.workspaceId },
                  serverId: input.mcpId,
                  endpoint: version.declaration.endpoint,
                  slot: binding.slot,
                },
                grant,
                reference
              )
            ) {
              throw new OperationError(
                'invalid_request',
                `Person Action credential binding for slot ${binding.slot} requires an active exact action-mcp grant for this endpoint.`,
                400
              );
            }
          }
        }
        const { value, replayed } = await updateMcpBindingOffMain(dataRoot, {
          reviewPolicy: readSupplyPolicy,
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) {
          await activateSavedMcpCatalog(
            input.workspaceId,
            input.mcpId,
            value.catalog,
            context.signal
          );
        }
        const savedBinding = value.catalog.mcp.bindings.find(
          (item) => item.entryId === input.mcpId
        );
        const personActions = projectMcpPersonActionsSummary(
          savedBinding?.personActions,
          input.personActions === undefined
        );
        return { revision: value.revision, ...(personActions ? { personActions } : {}) };
      } catch (error) {
        catalogFailure(error, 'mcp_binding_failed');
      }
    },
    'catalog.plugin-list': async (input, context) => {
      try {
        const catalog = await readWorkspaceCatalogOffMain(
          dataRoot,
          input.workspaceId,
          context.caller,
          context.signal,
          { confirmedTargetKinds: ['plugin'] }
        );
        return { items: pluginEntries(catalog) };
      } catch (error) {
        catalogFailure(error, 'plugin_catalog_list_failed');
      }
    },
    'catalog.plugin-import': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value, replayed } = await importPluginOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await context.recheckAdmission?.();
          },
          signal: context.signal,
        });
        if (!replayed) {
          await afterMutation(input.workspaceId, context.signal);
        }
        return {
          diagnostics: value.diagnostics,
          entry: value.entry,
          revision: value.revision,
          versionDigest: value.versionDigest,
        };
      } catch (error) {
        catalogFailure(error, 'plugin_import_failed');
      }
    },
  } satisfies FamilyImplementations<typeof CATALOG_OPERATION_DEFINITIONS>;
}

/** Builds the redacted catalog summary. */
function summarizeCatalog(
  catalog: Awaited<ReturnType<typeof readWorkspaceCatalogOffMain>>,
  usersOf: ReturnType<ToolServerUsers> | undefined
) {
  return {
    candidates: catalog.skills.candidates.map(publicSkillCandidate),
    mcp: mcpEntries(catalog).map((entry) => ({
      ...entry,
      ...(usersOf && entry.enabled ? { usedByAgents: usersOf(entry.id) } : {}),
    })),
    plugins: pluginEntries(catalog),
    revision: catalog.revision,
    readSet: catalog.readSet,
    skills: catalog.skills.entries.map((entry) => {
      const pin = catalog.skills.pins.find((item) => item.entryId === entry.id);
      return {
        ...entry,
        pinDigest: pin?.digest ?? null,
        ...(pin?.pinAuditRef === undefined ? {} : { pinAuditRef: pin.pinAuditRef }),
        versions: catalog.skills.versions
          .filter((version) => version.entryId === entry.id)
          .map((version) => ({
            contentState: version.contentState,
            createdAt: version.createdAt,
            digest: version.digest,
          })),
      };
    }),
  };
}

export { mcpEntries } from './resource-catalog.js';

/** Classifies known native catalog refusals locally; unexpected exceptions keep their identity. */
export function catalogFailure(error: unknown, code: string): never {
  if (error instanceof OperationError) {
    if (error.code === 'catalog_not_found') {
      throw new OperationError(code, error.message, 404, { cause: error });
    }
    throw error;
  }
  if (error instanceof ControlStoreWorkerError && error.code === 'commit-unknown') {
    throw new OperationError(
      'recovery_required',
      'Catalog command completion evidence is unavailable. Inspect the result before a new request.',
      409,
      { cause: error }
    );
  }
  if (error instanceof SkillSourceInputError)
    throw new OperationError('invalid_request', error.message, 400, { cause: error });
  if (error instanceof IdempotencyKeyConflictError)
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  if (error instanceof SkillCandidateArtifactError)
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  if (error instanceof CatalogConflictError)
    throw new OperationError('conflict', error.message, 409, { cause: error });
  if (error instanceof CatalogRetentionError)
    throw new OperationError('resource_retained', error.message, 409, {
      cause: error,
      details: { references: error.references },
    });
  if (error instanceof CatalogContentUnavailableError)
    throw new OperationError('resource_unavailable', error.message, 503, { cause: error });
  if (error instanceof CatalogInputError)
    throw new OperationError('invalid_request', error.message, 400, { cause: error });
  if (error instanceof CatalogNotFoundError)
    throw new OperationError(code, error.message, 404, { cause: error });
  if (error instanceof CatalogForbiddenError)
    throw new OperationError('catalog_forbidden', error.message, 403, { cause: error });
  if (error instanceof CatalogIntegrityError)
    throw new OperationError('recovery_required', error.message, 409, { cause: error });
  if (error instanceof McpBindingValidationError)
    throw new OperationError('invalid_request', z.prettifyError(error.validationError), 400, {
      cause: error,
    });
  if (error instanceof Error && error.message.startsWith('Resource tree'))
    throw new OperationError('invalid_request', error.message, 400, { cause: error });
  if (error instanceof SyntaxError || error instanceof z.ZodError)
    throw new OperationError(code, publishedErrorMessage(error), 404, { cause: error });
  throw error;
}

/** Narrows optional tree fields so exactOptionalPropertyTypes stays satisfied. */
function catalogTree(
  tree: ReadonlyArray<{
    contentBase64?: string | undefined;
    executable?: boolean | undefined;
    kind: 'directory' | 'file';
    path: string;
  }>
): CatalogTreeFile[] {
  return tree.map((entry) => ({
    kind: entry.kind,
    path: entry.path,
    ...(entry.contentBase64 !== undefined ? { contentBase64: entry.contentBase64 } : {}),
    ...(entry.executable !== undefined ? { executable: entry.executable } : {}),
  }));
}
