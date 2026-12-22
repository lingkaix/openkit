import { CATALOG_OPERATION_DEFINITIONS, type OperationInput } from '@openkit/app-api-schemas';
import type { ResourceCatalogDocument } from '@openkit/config-schema';
import { z } from 'zod';
import { publishedErrorMessage } from '../api-errors.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import {
  currentAccessTokenActor,
  isWorkspaceOperationAuthorized,
} from '../auth/operation-authorizer.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import {
  readSkillCandidateArtifact,
  requireSkillCandidateArtifactAccess,
  SkillCandidateArtifactError,
  type SkillCandidateArtifactSelection,
} from '../skill-candidate-artifact.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  CatalogConflictError,
  CatalogContentUnavailableError,
  CatalogForbiddenError,
  CatalogInputError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  CatalogRetentionError,
  type CatalogTreeFile,
  type importWorkspaceSkill,
  loadWorkspaceResourceCatalog,
  McpBindingValidationError,
  mcpEntries,
  type submitWorkspaceSkillCandidate,
  validateCatalogTree,
} from './resource-catalog.js';
import {
  acquireRemoteEcosystemSkill,
  checkEcosystemSkillUpdate,
} from './skill-ecosystem-source.js';
import {
  diffWorkspaceSkillVersions,
  readWorkspaceSkillContent,
  readWorkspaceSkillVersion,
} from './skill-inspection.js';
import { SkillSourceInputError } from './skill-source.js';
import {
  checkSkillImportReceiptOffMain,
  createMcpOffMain,
  decideSkillCandidateOffMain,
  importPluginOffMain,
  importSkillOffMain,
  pinSkillOffMain,
  purgeSkillOffMain,
  removeMcpOffMain,
  removeSkillOffMain,
  type SupplyCommandSender,
  selectMcpOffMain,
  selectSkillOffMain,
  submitSkillCandidateOffMain,
  updateMcpBindingOffMain,
  withdrawSkillCandidateOffMain,
} from './supply-storage.js';

const ARTIFACT_EVIDENCE_PREFIX = 'artifact:';

/** Keeps the complete selected Artifact identity in the existing candidate evidence references. */
function artifactEvidence(selection: SkillCandidateArtifactSelection): string {
  const { workspaceId, artifactId, version, contentDigest } = selection;
  return `${ARTIFACT_EVIDENCE_PREFIX}${JSON.stringify({ workspaceId, artifactId, version, contentDigest })}`;
}

/** Narrow dependencies needed by Workspace resource catalog operations. */
export interface SupplyOperationDependencies {
  readonly dataRoot: string;
  readonly runtimeConfig?:
    | Pick<RuntimeConfigManager, 'current' | 'reload' | 'matchesWorkspaceMcpEntry'>
    | undefined;
}

function commandSender(context: AdmittedOperationContext): SupplyCommandSender {
  const actor = publicOperationActor(context);
  const authentication = context.authentication ?? auditAuthenticationFromActor(actor);
  return {
    actor: context.actorRef,
    ...(authentication ? { authentication } : {}),
  };
}

/** Joins catalog definitions to immutable supply and off-Main Workspace storage operations. */
export function createCatalogOperationImplementations(dependencies: SupplyOperationDependencies) {
  const { dataRoot, runtimeConfig } = dependencies;
  const afterMutation = async () => {
    await runtimeConfig?.reload({ dryRun: false, mode: 'safe' });
  };

  /** Reports actual activation once the revision and its required Audit have settled. */
  const activateSavedMcpCatalog = async (
    workspaceId: string,
    entryId: string,
    saved: ResourceCatalogDocument
  ) => {
    let reloadStatus: 'failed' | 'rejected' | 'superseded' | 'unknown' = 'unknown';
    let cause: unknown;
    try {
      const reload = await runtimeConfig?.reload({ dryRun: false, mode: 'safe' });
      if (runtimeConfig && reload?.status === 'applied') {
        const confirmed = runtimeConfig.matchesWorkspaceMcpEntry(workspaceId, entryId, saved);
        if (confirmed === true) return;
        if (confirmed === false) reloadStatus = 'superseded';
      } else if (reload?.status === 'failed' || reload?.status === 'rejected') {
        reloadStatus = reload.status;
      }
    } catch (error) {
      cause = error;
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

  const createMcp = async (
    input: OperationInput<'catalog.mcp-create'> | OperationInput<'catalog.mcp-stage-version'>,
    context: AdmittedOperationContext
  ) => {
    const stage = 'mcpId' in input;
    try {
      await context.recheckAdmission?.();
      const { value } = await createMcpOffMain(dataRoot, {
        caller: context.caller,
        sender: commandSender(context),
        command: input,
        signal: context.signal,
      });
      if (stage) {
        await afterMutation();
      } else {
        await activateSavedMcpCatalog(input.workspaceId, value.entryId, value.catalog);
      }
      const entry = mcpEntries(value.catalog).find((item) => item.id === value.entryId);
      if (!entry) {
        throw new CatalogIntegrityError('Saved MCP entry could not be projected.');
      }
      return {
        entry,
        revision: value.revision,
        versionDigest: value.versionDigest,
      };
    } catch (error) {
      catalogFailure(error, 'mcp_create_failed');
    }
  };

  return {
    'catalog.read': (input) => {
      try {
        return summarizeCatalog(loadWorkspaceResourceCatalog(dataRoot, input.workspaceId));
      } catch (error) {
        catalogFailure(error, 'catalog_read_failed');
      }
    },
    'catalog.skill-list': (input) => {
      try {
        return { items: loadWorkspaceResourceCatalog(dataRoot, input.workspaceId).skills.entries };
      } catch (error) {
        catalogFailure(error, 'skill_catalog_list_failed');
      }
    },
    'catalog.skill-version-list': (input) => {
      try {
        const catalog = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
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
    'catalog.skill-version-read': (input) => {
      try {
        return {
          version: publicSkillVersion(
            readWorkspaceSkillVersion({
              dataRoot,
              digest: input.digest,
              entryId: input.skillId,
              workspaceId: input.workspaceId,
            })
          ),
        };
      } catch (error) {
        catalogFailure(error, 'skill_version_read_failed');
      }
    },
    'catalog.skill-update-check': async (input, context) => {
      try {
        revalidate(input.workspaceId, 'catalog.skill-update-check', context);
        const version = readWorkspaceSkillVersion({
          dataRoot,
          workspaceId: input.workspaceId,
          entryId: input.skillId,
          digest: input.digest,
        });
        const result = await checkEcosystemSkillUpdate(version);
        await context.recheckAdmission?.();
        revalidate(input.workspaceId, 'catalog.skill-update-check', context);
        return result;
      } catch (error) {
        catalogFailure(error, 'skill_update_check_failed');
      }
    },
    'catalog.skill-content-read': (input) => {
      try {
        return readWorkspaceSkillContent({
          dataRoot,
          digest: input.digest,
          entryId: input.skillId,
          path: input.path,
          workspaceId: input.workspaceId,
        });
      } catch (error) {
        catalogFailure(error, 'skill_content_read_failed');
      }
    },
    'catalog.skill-diff': (input) => {
      try {
        return diffWorkspaceSkillVersions({
          dataRoot,
          baseDigest: input.baseDigest,
          candidateDigest: input.candidateDigest,
          entryId: input.skillId,
          workspaceId: input.workspaceId,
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
          signal: context.signal,
        });
        if (!replayed) await afterMutation();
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
          signal: context.signal,
        });
        if (!replayed) await afterMutation();
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'skill_purge_failed');
      }
    },
    'catalog.skill-import': async (input, context) => {
      try {
        const sender = commandSender(context);
        let settled: {
          readonly entryId: string;
          readonly digest: string;
          readonly revision: number;
        };
        let replayed = false;
        if (input.source !== undefined) {
          const check = await checkSkillImportReceiptOffMain(dataRoot, {
            workspaceId: input.workspaceId,
            caller: context.caller,
            sender,
            publicInput: input,
            signal: context.signal,
          });
          if (check.status === 'hit') {
            settled = check;
            replayed = true;
          } else {
            await context.recheckAdmission?.();
            if (
              loadWorkspaceResourceCatalog(dataRoot, input.workspaceId).revision !==
              input.expectedRevision
            ) {
              throw new CatalogConflictError();
            }
            const acquired = await acquireRemoteEcosystemSkill({
              source: input.source,
              sourceSubpath: input.sourceSubpath,
              sourceSkillName: input.sourceSkillName,
            });
            await context.recheckAdmission?.();
            const write = await importSkillOffMain(dataRoot, {
              caller: context.caller,
              sender,
              publicInput: input,
              tree: acquired.tree,
              sourceLocator: acquired.sourceLocator,
              sourceCommit: acquired.sourceCommit,
              sourceSubpath: acquired.sourceSubpath,
              signal: context.signal,
            });
            settled = write.value;
            replayed = write.replayed;
          }
        } else {
          await context.recheckAdmission?.();
          const write = await importSkillOffMain(dataRoot, {
            caller: context.caller,
            sender,
            publicInput: input,
            tree: catalogTree(input.tree!),
            signal: context.signal,
          });
          settled = write.value;
          replayed = write.replayed;
        }
        if (!replayed) await afterMutation();
        const catalog = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
        const entry = catalog.skills.entries.find((item) => item.id === settled.entryId);
        const version = catalog.skills.versions.find(
          (item) => item.entryId === settled.entryId && item.digest === settled.digest
        );
        if (!entry || !version) {
          throw new CatalogIntegrityError('Skill import receipt has no retained version.');
        }
        return {
          entry,
          revision: catalog.revision,
          version: publicSkillVersion(version),
        };
      } catch (error) {
        catalogFailure(error, 'skill_import_failed');
      }
    },
    'catalog.skill-candidate-submit': async (input, context) => {
      try {
        revalidate(input.workspaceId, 'catalog.skill-candidate-submit', context);
        requireAuthenticatedIntegration(context);
        const actor = publicOperationActor(context);
        let tree: readonly CatalogTreeFile[];
        let producer: { readonly kind: 'user' | 'agent' | 'system'; readonly id: string };
        let uploadedSourceId: string | null = null;
        let evidenceRefs: string[] = [];
        let auditLineage:
          | { readonly threadId: string; readonly turnId: string; readonly agentId: string | null }
          | undefined;
        if (input.artifact !== undefined) {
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
          sender: commandSender(context),
          command: input,
          tree,
          producer,
          uploadedSourceId,
          evidenceRefs,
          auditLineage,
          signal: context.signal,
        });
        if (!replayed) await afterMutation();
        await context.recheckAdmission?.();
        revalidate(input.workspaceId, 'catalog.skill-candidate-submit', context);
        if (input.artifact !== undefined) {
          await checkArtifactAccess({ workspaceId: input.workspaceId, ...input.artifact }, context);
        }
        const catalog = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
        const candidate = catalog.skills.candidates.find((item) => item.id === value.candidateId);
        if (
          !candidate ||
          candidate.entryId !== input.skillId ||
          candidate.baseDigest !== input.baseDigest ||
          candidate.summary !== input.summary ||
          candidate.submitter?.id !== actor.userId ||
          (input.artifact !== undefined
            ? !candidate.evidenceRefs.includes(
                artifactEvidence({ workspaceId: input.workspaceId, ...input.artifact })
              )
            : candidate.candidateDigest !== validateCatalogTree(catalogTree(input.tree!)).digest)
        ) {
          throw new CatalogIntegrityError('Skill submission receipt does not match its candidate.');
        }
        return { candidate: publicSkillCandidate(candidate), revision: catalog.revision };
      } catch (error) {
        catalogFailure(error, 'skill_candidate_failed');
      }
    },
    'catalog.skill-candidate-decide': async (input, context) => {
      try {
        revalidate(input.workspaceId, 'catalog.skill-candidate-decide', context);
        const beforeCatalog = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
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
          sender: commandSender(context),
          command: input,
          signal: context.signal,
        });
        if (!replayed) await afterMutation();
        const afterCatalog = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
        const afterCandidate = afterCatalog.skills.candidates.find(
          (item) => item.id === value.candidateId
        );
        if (
          !afterCandidate ||
          afterCandidate.disposition !== input.decision ||
          afterCandidate.decision?.actor.kind !== 'user' ||
          afterCandidate.decision?.actor.id !== publicOperationActor(context).userId
        ) {
          throw new CatalogIntegrityError('Skill decision receipt does not match its candidate.');
        }
        await checkCandidateEvidenceAccess(input.workspaceId, afterCandidate.evidenceRefs, context);
        return { revision: afterCatalog.revision };
      } catch (error) {
        catalogFailure(error, 'skill_candidate_decision_failed');
      }
    },
    'catalog.skill-candidate-withdraw': async (input, context) => {
      try {
        revalidate(input.workspaceId, 'catalog.skill-candidate-withdraw', context);
        const beforeCatalog = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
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
        const configurationOwner = isWorkspaceOperationAuthorized(
          { dataRoot },
          publicOperationActor(context),
          input.workspaceId,
          { mutating: true, policyOperation: 'workspace.configure' }
        );
        const { value, replayed } = await withdrawSkillCandidateOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          configurationOwner,
          signal: context.signal,
        });
        if (!replayed) await afterMutation();
        const afterCatalog = loadWorkspaceResourceCatalog(dataRoot, input.workspaceId);
        const afterCandidate = afterCatalog.skills.candidates.find(
          (item) => item.id === value.candidateId
        );
        if (
          !afterCandidate ||
          afterCandidate.disposition !== 'withdrawn' ||
          afterCandidate.decision?.actor.kind !== 'user' ||
          afterCandidate.decision?.actor.id !== publicOperationActor(context).userId
        ) {
          throw new CatalogIntegrityError('Skill decision receipt does not match its candidate.');
        }
        await checkCandidateEvidenceAccess(input.workspaceId, afterCandidate.evidenceRefs, context);
        return { revision: afterCatalog.revision };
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
          signal: context.signal,
        });
        if (!replayed) await afterMutation();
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
          signal: context.signal,
        });
        if (!replayed) await afterMutation();
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'skill_pin_failed');
      }
    },
    'catalog.mcp-list': (input) => {
      try {
        return { items: mcpEntries(loadWorkspaceResourceCatalog(dataRoot, input.workspaceId)) };
      } catch (error) {
        catalogFailure(error, 'mcp_catalog_list_failed');
      }
    },
    'catalog.mcp-create': createMcp,
    'catalog.mcp-stage-version': createMcp,
    'catalog.mcp-remove': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value } = await removeMcpOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          signal: context.signal,
        });
        await activateSavedMcpCatalog(input.workspaceId, input.mcpId, value.catalog);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'mcp_remove_failed');
      }
    },
    'catalog.mcp-select': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value } = await selectMcpOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          signal: context.signal,
        });
        await activateSavedMcpCatalog(input.workspaceId, input.mcpId, value.catalog);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'mcp_select_failed');
      }
    },
    'catalog.mcp-binding': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value } = await updateMcpBindingOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          signal: context.signal,
        });
        await activateSavedMcpCatalog(input.workspaceId, input.mcpId, value.catalog);
        return { revision: value.revision };
      } catch (error) {
        catalogFailure(error, 'mcp_binding_failed');
      }
    },
    'catalog.plugin-list': (input) => {
      try {
        return { items: pluginEntries(loadWorkspaceResourceCatalog(dataRoot, input.workspaceId)) };
      } catch (error) {
        catalogFailure(error, 'plugin_catalog_list_failed');
      }
    },
    'catalog.plugin-import': async (input, context) => {
      try {
        await context.recheckAdmission?.();
        const { value } = await importPluginOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          signal: context.signal,
        });
        await afterMutation();
        const entry = pluginEntries(value.catalog).find((item) => item.id === value.entryId);
        if (!entry) {
          throw new CatalogIntegrityError('Saved plugin entry could not be projected.');
        }
        return {
          diagnostics: value.diagnostics,
          entry,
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
function summarizeCatalog(catalog: ReturnType<typeof loadWorkspaceResourceCatalog>) {
  return {
    candidates: catalog.skills.candidates.map(publicSkillCandidate),
    mcp: mcpEntries(catalog),
    plugins: pluginEntries(catalog),
    revision: catalog.revision,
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

/** Projects exact immutable metadata without retained descriptive annotations. */
function publicSkillVersion(version: ReturnType<typeof importWorkspaceSkill>['version']) {
  return {
    contentState: version.contentState,
    createdAt: version.createdAt,
    digest: version.digest,
    digestFormat: version.digestFormat,
    entryId: version.entryId,
    inventory: version.inventory,
    producer: version.producer,
    provenance: version.provenance,
    publisherVersion: version.publisherVersion,
  };
}

/** Projects candidate lineage and its exact retained decision. */
function publicSkillCandidate(
  candidate: ReturnType<typeof submitWorkspaceSkillCandidate>['candidate']
) {
  return {
    baseDigest: candidate.baseDigest,
    candidateDigest: candidate.candidateDigest,
    createdAt: candidate.createdAt,
    decision: candidate.decision,
    disposition: candidate.disposition,
    entryId: candidate.entryId,
    id: candidate.id,
    producer: candidate.producer,
    submitter: candidate.submitter,
    summary: candidate.summary,
  };
}

/** Projects redacted plugin entries. */
function pluginEntries(catalog: ReturnType<typeof loadWorkspaceResourceCatalog>) {
  return catalog.plugins.entries.map((entry) => {
    const installation = catalog.plugins.installations.find((item) => item.pluginId === entry.id);
    const version = catalog.plugins.versions.find(
      (item) => item.digest === installation?.versionDigest
    );
    return {
      availability: entry.availability,
      description: entry.description,
      displayName: entry.displayName,
      id: entry.id,
      installedVersionDigest: installation?.versionDigest ?? null,
      memberCount: version?.members.length ?? 0,
    };
  });
}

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
