import { isDeepStrictEqual } from 'node:util';
import {
  type ConfigReadSet,
  type ConfigurationCandidateArtifact,
  ConfigurationCandidateArtifactSchema,
  type ProposeAdministrationConfigurationRequest,
  ProposeAdministrationConfigurationRequestSchema,
  ValidatedPolicyEditSchema,
} from '@openkit/app-api-schemas';
import {
  AgentConfigV2Schema,
  AuthoredAgentConfigSchema,
  AuthoredProviderProfileSchema,
  type ConfigEntityKey,
  GatewayConfigSchema,
  GatewayLogicalModelSchema,
  isGatewayConcreteRouteMember,
  ModelPresetsConfigSchema,
  ModelPresetTiersSchema,
  ProviderConfigV2Schema,
  ProviderModelMetadataSchema,
  ProviderProfileSchema,
} from '@openkit/config-schema';
import { PolicyDocumentV1Schema, readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { applyEdits, modify } from 'jsonc-parser';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import { describeShippedDefaults, preparePolicyConfiguration } from '../policy/configuration.js';
import type { ProposalOrigin } from '../policy/policy-proposal.js';
import { policyRevisionKind } from '../policy/policy-revision-kind.js';
import { readActiveServerPolicyOffMain } from '../policy/policy-storage.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { isActiveS2ConfigRoot } from './boot-config.js';
import {
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from './configuration-revisions.js';
import { parseJsoncObject } from './jsonc.js';
import type { CoreMode } from './mode.js';
import { parseModelPresetsJsonc } from './model-presets.js';
import type { RuntimeConfigSnapshot } from './runtime-config.js';
import {
  prepareWorkerGitReadRepair,
  type WorkerGitReadRepairOwner,
} from './worker-git-read-repair.js';

/** Configuration that a candidate may change through its catalog fields. */
export type CatalogFamily = 'provider' | 'gateway' | 'policy';

/**
 * What the owner of a candidate needs.
 *
 * The caller has admitted `actor` as a deployment administrator, and the authority facts of every
 * Workspace are in place: a Policy candidate is checked against all Workspaces that it names.
 */
export interface ConfigurationCandidateOwner extends WorkerGitReadRepairOwner {
  readonly actor: Actor;
  readonly mode: CoreMode;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
}

/** Where the immutable text of a candidate was stored. */
export interface PublishedCandidate {
  readonly artifactId: string;
  readonly artifactVersion: 1;
  readonly contentDigest: string;
}

const APPLY_COMMAND = 'administration.configuration.apply';

const modelPresetsChangeSchema = z.strictObject({
  tiers: ModelPresetTiersSchema,
});

/** Editable fields leave out secret references, account bindings and open extensions. */
const changeSchemas = {
  provider: z.strictObject({
    displayName: z.string().min(1).optional(),
    models: z.array(z.string().min(1)).min(1).optional(),
    defaultModel: z.string().min(1).optional(),
    modelMetadata: ProviderModelMetadataSchema.optional(),
  }),
  gateway: z.strictObject({
    logicalModels: z.array(GatewayLogicalModelSchema).optional(),
    defaultLogicalModelId: z.string().min(1).optional(),
  }),
  policy: ValidatedPolicyEditSchema,
};

/** The failure never shows a value: a validation message could disclose private configuration. */
function fail(code: string): never {
  throw new RuntimeConfigFileServiceError(
    code,
    'Configuration request cannot be applied; inspect the current target and candidate.',
    409
  );
}

/** Shows only the fields that a candidate may change; the others stay private in the file. */
function project(family: CatalogFamily, value: object, targetId?: string): Record<string, unknown> {
  if (family === 'policy') return { ...PolicyDocumentV1Schema.parse(value) };
  const schema =
    family === 'gateway' && targetId === 'model-presets'
      ? modelPresetsChangeSchema
      : changeSchemas[family];
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => Object.hasOwn(schema.shape, key))
  );
}

/** Standing Core SQLite read target carried by S2 configuration reads (never synthesized at submit time). */
interface S2ReadTarget {
  readonly key: ConfigEntityKey;
  readonly readSet: ConfigReadSet;
}

function assertReadSetPresentAndAligned(request: {
  readonly expectedRevision: string;
  readonly readSet?: ConfigReadSet | undefined;
  readonly kind?: string | undefined;
}): ConfigReadSet {
  if (!request.readSet) {
    throw new RuntimeConfigFileServiceError(
      'config_read_set_required',
      'kind' in request
        ? 'This configuration candidate does not carry a reviewed readSet. Read the current configuration and approve a new candidate.'
        : 'A reviewed readSet is required. Read the current configuration and propose again.',
      409
    );
  }
  if (request.readSet.expectedRevision !== request.expectedRevision) {
    throw new RuntimeConfigFileServiceError(
      'config_read_set_conflict',
      'The reviewed readSet expectedRevision does not match expectedRevision. Read the current configuration and propose again.',
      409
    );
  }
  return request.readSet;
}

async function resolveProposalReadSetThroughCore(
  dataRoot: string,
  key: ConfigEntityKey,
  reviewedReadSet: ConfigReadSet,
  content: string
): Promise<ConfigReadSet> {
  const validation = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    configStorageOperations.ops.validateTextCore,
    {
      key,
      expectedRevisionId: reviewedReadSet.expectedRevision,
      text: content,
      remove: false,
      allowChannelRefusalRemoval: true,
    }
  );
  if (!validation.valid || !validation.readSet || !validation.currentReadSet) {
    fail('configuration_dependency_unavailable');
  }
  if (!isDeepStrictEqual(reviewedReadSet, validation.currentReadSet)) {
    throw new RuntimeConfigFileServiceError(
      'config_read_set_conflict',
      'The reviewed configuration revision, installation generation, or dependencies changed. Read the current configuration and propose again.',
      409
    );
  }
  return {
    expectedRevision: reviewedReadSet.expectedRevision,
    targetGeneration: reviewedReadSet.targetGeneration,
    dependencies: validation.readSet.dependencies,
  };
}

/** Finds one registered Agent by its identity off Main, with the text and revision of the same read. */
export async function findAgentConfiguration(
  agentId: string,
  dataRoot?: string,
) {
    const key: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: agentId,
    };
    const read = await getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
      { key }
    );
    if (
      !read.selected ||
      read.selected.removed ||
      read.selected.document === null ||
      !read.readSet
    ) {
      fail('configuration_target_not_found');
    }
    const parsedV2 = AgentConfigV2Schema.safeParse(read.selected.document);
    if (!parsedV2.success) fail('configuration_target_not_found');
    const parsed = AuthoredAgentConfigSchema.safeParse({ ...parsedV2.data, schemaVersion: 1 });
    if (!parsed.success) fail('configuration_target_not_found');
    const content = `${JSON.stringify(parsedV2.data, null, 2)}\n`;
    return {
      read: {
        file: {
          id: `agents/${agentId}.agent.jsonc`,
          kind: 'agent' as const,
          exists: true,
          revision: read.selected.revisionId,
        },
        content,
      },
      authored: parsedV2.data as unknown as Record<string, unknown>,
      value: parsed.data,
      s2Target: { key, readSet: read.readSet } satisfies S2ReadTarget,
    };
}

/** Lists the files of one catalog family off Main with the identity that a caller may name. */
async function catalogFilesAsync(
  owner: S2AuthorityHint & {
    readonly dataRoot?: string | undefined;
  },
  family: 'provider' | 'gateway'
) {
  const { dataRoot, files } = owner;
    const client = getCoreStorageClient(dataRoot);
    const listed = await client.read(
      coreTarget(dataRoot),
      configStorageOperations.ops.listHeadsWithGenerationCore,
      { scopeKind: 'server', ownerId: 'server', includeRemoved: false }
    );
    const matchingHeads = listed.items.filter((head) =>
      family === 'gateway'
        ? head.kind === 'gateway' || head.kind === 'model-presets'
        : head.kind === 'provider'
    );
    const results = await Promise.all(
      matchingHeads.map(async (head) => {
        const key: ConfigEntityKey = {
          scopeKind: head.scope_kind,
          ownerId: head.owner_id,
          kind: head.kind,
          instanceId: head.instance_id,
        };
        const read = await client.read(
          coreTarget(dataRoot),
          configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
          { key }
        );
        if (
          !read.selected ||
          read.selected.removed ||
          read.selected.document === null ||
          !read.readSet
        )
          return null;
        const content = `${JSON.stringify(read.selected.document, null, 2)}\n`;
        const s2Target: S2ReadTarget = {
          key,
          readSet: read.readSet,
        };
        if (key.kind === 'model-presets') {
          const parsed = ModelPresetsConfigSchema.parse(read.selected.document);
          return {
            targetId: 'model-presets',
            read: {
              file: {
                id: 'model-presets.jsonc',
                kind: 'model-preset' as const,
                exists: true,
                revision: read.selected.revisionId,
              },
              content,
            },
            value: () => parsed,
            s2Target,
          };
        }
        if (key.kind === 'gateway') {
          const parsed = GatewayConfigSchema.parse(read.selected.document);
          return {
            targetId: 'gateway',
            read: {
              file: {
                id: 'gateway.jsonc',
                kind: 'gateway' as const,
                exists: true,
                revision: read.selected.revisionId,
              },
              content,
            },
            value: () => parsed,
            s2Target,
          };
        }
        const parsed = ProviderConfigV2Schema.parse(read.selected.document);
        return {
          targetId: parsed.id,
          read: {
            file: {
              id: `providers/${parsed.id}.provider.jsonc`,
              kind: 'provider' as const,
              exists: true,
              revision: read.selected.revisionId,
            },
            content,
          },
          value: () => parsed,
          s2Target,
        };
      })
    );
    return results.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
}

/** Resolves an existing target off Main by its registered identity, never by a caller-chosen path. */
async function sourceAsync(
  owner: S2AuthorityHint & {
    readonly dataRoot?: string | undefined;
  },
  family: Exclude<CatalogFamily, 'policy'>,
  targetId: string
) {
  const matches = (await catalogFilesAsync(owner, family)).filter(
    (file) => file.targetId === targetId
  );
  const [match] = matches;
  if (!match || matches.length > 1) return fail('configuration_target_not_found');
  return { read: match.read, value: match.value(), s2Target: match.s2Target };
}

/** Lists the targets of a family off Main, or shows the editable fields of one with its exact revision. */
export async function readCatalogConfiguration(
  owner: S2AuthorityHint & {
    readonly dataRoot: string;
    readonly actor: Actor;
  },
  targetFamily: CatalogFamily,
  targetId?: string
) {
  if (targetFamily === 'policy') {
    if (targetId && targetId !== 'server') fail('configuration_target_not_found');
    const active = await readActiveServerPolicyOffMain(owner.dataRoot, CORE_CALLER);
    if (!active.initialized || !active.headRevisionId || !active.document)
      fail('policy_admission_unavailable');
    const target = { targetId: 'server', expectedRevision: active.headRevisionId };
    if (!targetId) return { targetFamily, targets: [target] };
    const shippedDefaults = await describeShippedDefaults(
      owner.dataRoot,
      active.document,
      owner.actor.userId
    );
    return {
      targetFamily,
      ...target,
      configuration: project(targetFamily, active.document),
      ...(shippedDefaults ? { shippedDefaults } : {}),
    };
  }
  if (targetId) {
    const { read, value, s2Target } = await sourceAsync(owner, targetFamily, targetId);
    const configuration = project(targetFamily, value, targetId);
      return {
        targetFamily,
        targetId,
        fileId: read.file.id,
        expectedRevision: read.file.revision,
        readSet: s2Target.readSet,
        configuration,
      };
  }
  const targets = await catalogFilesAsync(owner, targetFamily);
  return {
    targetFamily,
    targets: targets.map((target) =>
      target.s2Target
        ? {
            targetId: target.targetId,
            fileId: target.read.file.id,
            expectedRevision: target.read.file.revision,
            readSet: target.s2Target.readSet,
          }
    ),
  };
}

function toEditableJsonSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema, {
    override: ({ zodSchema, jsonSchema }) => {
      if (!(zodSchema instanceof z.ZodObject)) return;
      // A field that is always refused is not offered.
      for (const [name, field] of Object.entries(zodSchema.shape)) {
        if (field instanceof z.ZodOptional && field.unwrap() instanceof z.ZodNever)
          delete jsonSchema.properties?.[name];
      }
    },
  });
}

/** Describes the changes that a candidate of this family (or exact Gateway target) may contain. */
export function catalogChangeSchema(targetFamily: CatalogFamily, targetId?: string) {
  const excludedFields = [
    'credentials',
    'extensions',
    'endpoint',
    ...(targetFamily === 'policy' ? [] : ['policy']),
  ];
  if (targetFamily === 'gateway' && targetId === 'model-presets') {
    return {
      targetFamily,
      targetId,
      fileId: 'model-presets.jsonc' as const,
      schema: toEditableJsonSchema(modelPresetsChangeSchema),
      operation: 'update',
      excludedFields,
    };
  }
  return {
    targetFamily,
    ...(targetId === undefined ? {} : { targetId }),
    schema: toEditableJsonSchema(changeSchemas[targetFamily]),
    ...(targetFamily === 'gateway' && targetId === undefined
      ? {
          targetSchemas: {
            'model-presets': toEditableJsonSchema(modelPresetsChangeSchema),
          },
        }
      : {}),
    operation: 'update',
    excludedFields,
  };
}

/**
 * Validates one change against the exact current revision with the loader of the whole configuration.
 *
 * It writes nothing. A proposal stores the result as the candidate; applying it prepares the stored
 * candidate again and compares.
 *
 * @throws RuntimeConfigFileServiceError when the change does not fit the current configuration.
 */
export async function prepareConfigurationCandidate(
  owner: ConfigurationCandidateOwner,
  request: ProposeAdministrationConfigurationRequest | ConfigurationCandidateArtifact
) {
  if (request.targetFamily === 'policy')
    return await preparePolicyConfiguration({
      request,
      actor: owner.actor,
      mode: owner.mode,
      coreDb: { dataRoot: owner.dataRoot },
      ...('policyProposal' in request ? { candidate: request.policyProposal } : {}),
    });
  if (request.targetFamily === 'agent') {
    const { targetId, expectedRevision } = request;
    if (!owner.runtimeConfig().agentManifests.some(({ id }) => id === targetId))
      fail('configuration_target_not_found');
    const current = await findAgentConfiguration(
      targetId,
      owner.dataRoot,
    );
    const reviewedReadSet = current.s2Target ? assertReadSetPresentAndAligned(request) : undefined;
    if (current.read.file.revision !== expectedRevision) fail('config_revision_conflict');
    const repair = await prepareWorkerGitReadRepair(owner, request, current);
      const parsedRepair = AgentConfigV2Schema.safeParse(JSON.parse(repair.content));
      if (!parsedRepair.success) fail('configuration_validation_failed');
      const readSet =
        'kind' in request
          ? reviewedReadSet
          : await resolveProposalReadSetThroughCore(
              owner.dataRoot,
              current.s2Target.key,
              reviewedReadSet,
              repair.content
            );
      return { current, ...repair, restartRequired: false, s2Target: current.s2Target, readSet };
  }

  const { targetFamily, targetId } = request;
  const current = await sourceAsync(owner, targetFamily, targetId);
  const reviewedReadSet = current.s2Target ? assertReadSetPresentAndAligned(request) : undefined;
  if (current.read.file.revision !== request.expectedRevision) fail('config_revision_conflict');
  if (targetFamily === 'gateway' && targetId === 'model-presets') {
    if (current.read.file.id !== 'model-presets.jsonc') fail('configuration_target_not_found');
    const changes = modelPresetsChangeSchema.parse(request.changes);
    const merged = ModelPresetsConfigSchema.parse({ ...current.value, ...changes });
    const content = current.s2Target
      ? `${JSON.stringify(merged, null, 2)}\n`
      const readSet =
        'kind' in request
          ? reviewedReadSet
          : await resolveProposalReadSetThroughCore(
              owner.dataRoot,
              current.s2Target.key,
              reviewedReadSet,
              content
            );
      return {
        current,
        changes,
        content,
        before: project(targetFamily, current.value, targetId),
        after: project(targetFamily, merged, targetId),
        restartRequired: false,
        s2Target: current.s2Target,
        readSet,
      };
  }
  const changes: Record<string, unknown> = changeSchemas[targetFamily].parse(request.changes);
  if (Object.keys(changes).length === 0) fail('configuration_changes_required');
  const merged = { ...current.value, ...changes };
  const provider =
    targetFamily === 'provider'
      ? current.s2Target
        ? ProviderConfigV2Schema.parse(merged)
      : null;
  const gateway =
    targetFamily === 'gateway'
      ? GatewayConfigSchema.parse(merged)
  const content = current.s2Target
    ? `${JSON.stringify(provider ?? gateway, null, 2)}\n`
    const readSet =
      'kind' in request
        ? reviewedReadSet
        : await resolveProposalReadSetThroughCore(
            owner.dataRoot,
            current.s2Target.key,
            reviewedReadSet,
            content
          );
    return {
      current,
      changes,
      content,
      before: project(targetFamily, current.value, targetId),
      after: project(targetFamily, (provider ?? gateway) as object, targetId),
      restartRequired: false,
      s2Target: current.s2Target,
      readSet,
    };
}

/** History supplies the authenticated proposer and home, and accepts the exact returned candidate. */
export async function preparePolicyCandidate(
  owner: ConfigurationCandidateOwner,
  request: Extract<ProposeAdministrationConfigurationRequest, { targetFamily: 'policy' }>,
  origin: Pick<ProposalOrigin, 'historyWorkspaceId' | 'proposer'>
) {
  if (request.scope && request.scope.kind !== 'server') fail('configuration_target_not_found');
  const prepared = await preparePolicyConfiguration({
    request,
    actor: owner.actor,
    mode: owner.mode,
    coreDb: { dataRoot: owner.dataRoot },
    proposer: origin.proposer,
  });
  const revisions = createConfigurationRevisionService(
    createConfigurationRevisionRegistry([policyRevisionKind])
  );
  const { reviewContextDigest } = await revisions.preview(
    owner.dataRoot,
    'policy',
    { kind: 'server' },
    {
      expectedHeadRevisionId: request.expectedRevision,
      ...prepared.changes,
      historyWorkspaceId: origin.historyWorkspaceId,
      proposer: origin.proposer,
      serverMode: owner.mode === 'server',
    },
    CORE_CALLER
  );
  if (
    request.reviewContextDigest !== undefined &&
    request.reviewContextDigest !== reviewContextDigest
  )
    fail('configuration_candidate_conflict');
  const preview = ConfigurationCandidateArtifactSchema.parse({
    ...request,
    kind: 'administration-configuration-candidate',
    command: APPLY_COMMAND,
    operation: 'update',
    before: prepared.before,
    after: prepared.after,
    changes: prepared.changes,
    originalEdit: request.changes,
    policyProposal: prepared.policyProposal,
    reviewContextDigest,
    restartRequired: false,
    ...(prepared.warnings.length ? { warnings: prepared.warnings } : {}),
    ...(prepared.shippedDefaults ? { shippedDefaults: prepared.shippedDefaults } : {}),
  });
  if (preview.targetFamily !== 'policy') fail('configuration_candidate_conflict');
  return { preview, plan: prepared.plan };
}

/**
 * Prepares a change and stores it as an immutable candidate, which a person then reviews.
 *
 * @param publish Stores the exact text of the candidate and answers what identifies it.
 */
export async function proposeConfiguration(
  owner: ConfigurationCandidateOwner,
  value: unknown,
  publish: (text: string) => Promise<PublishedCandidate>
) {
  const request = ProposeAdministrationConfigurationRequestSchema.parse(value);
  // Generic artifact publication cannot establish an original Policy proposal.
  if (request.targetFamily === 'policy') fail('configuration_candidate_conflict');
  const prepared = await prepareConfigurationCandidate(owner, request);
  const preview = ConfigurationCandidateArtifactSchema.parse({
    ...request,
    ...(request.targetFamily === 'gateway' && request.targetId === 'model-presets'
      ? { fileId: 'model-presets.jsonc' as const }
      : {}),
    changes: prepared.changes,
    kind: 'administration-configuration-candidate',
    before: prepared.before,
    after: prepared.after,
    restartRequired: prepared.restartRequired,
    command: APPLY_COMMAND,
    operation: 'update',
    ...('readSet' in prepared && prepared.readSet ? { readSet: prepared.readSet } : {}),
    ...('failureEvidence' in prepared ? { failureEvidence: prepared.failureEvidence } : {}),
  });
  const candidate = await publish(JSON.stringify(preview));
  return {
    candidate,
    preview,
    ...('plan' in prepared ? { plan: prepared.plan } : {}),
    confirmation: { action: APPLY_COMMAND, contentDigest: candidate.contentDigest },
  };
}
