import {
  type ConfigurationCandidateArtifact,
  ConfigurationCandidateArtifactSchema,
  type ProposeAdministrationConfigurationRequest,
  ProposeAdministrationConfigurationRequestSchema,
  ValidatedPolicyEditSchema,
} from '@openkit/app-api-schemas';
import {
  AuthoredAgentConfigSchema,
  AuthoredProviderProfileSchema,
  GatewayConfigSchema,
  GatewayLogicalModelSchema,
  isGatewayConcreteRouteMember,
  ModelPresetsConfigSchema,
  ModelPresetTiersSchema,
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
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from './configuration-revisions.js';
import { parseJsoncObject } from './jsonc.js';
import type { CoreMode } from './mode.js';
import { parseModelPresetsJsonc } from './model-presets.js';
import type { RuntimeConfigSnapshot } from './runtime-config.js';
import {
  type AsyncRuntimeConfigFileService,
  RuntimeConfigFileServiceError,
  runtimeConfigCandidateRequiresRestart,
} from './runtime-config-files.js';
import {
  prepareWorkerGitReadRepair,
  type WorkerGitReadRepairOwner,
} from './worker-git-read-repair.js';

/** Off-Main file reader and draft validator required by serving candidate operations. */
export type CandidateFileService = Pick<
  AsyncRuntimeConfigFileService,
  'listFiles' | 'readFile' | 'validate'
>;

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
  readonly files: CandidateFileService;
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

/** Finds one registered Agent by its identity off Main, with the text and revision of the same read. */
export async function findAgentConfiguration(
  files: Pick<CandidateFileService, 'listFiles' | 'readFile'>,
  agentId: string
) {
  const listed = await files.listFiles();
  const agentFiles = listed.files.filter((file) => file.kind === 'agent');
  const reads = await Promise.all(
    agentFiles.map(async (file) => {
      const read = await files.readFile(file.id);
      const authored = parseJsoncObject(read.content, file.id);
      const parsed = AuthoredAgentConfigSchema.safeParse(authored);
      return parsed.success && parsed.data.id === agentId
        ? { read, authored, value: parsed.data }
        : null;
    })
  );
  const matches = reads.filter((item): item is NonNullable<typeof item> => item !== null);
  const [match] = matches;
  return match && matches.length === 1 ? match : fail('configuration_target_not_found');
}

/** Lists the files of one catalog family off Main with the identity that a caller may name. */
async function catalogFilesAsync(
  { files }: { readonly files: Pick<CandidateFileService, 'listFiles' | 'readFile'> },
  family: 'provider' | 'gateway'
) {
  const listed = await files.listFiles();
  const entries = listed.files.filter((file) =>
    family === 'gateway'
      ? file.kind === 'gateway' || file.kind === 'model-preset'
      : file.kind === family
  );
  return await Promise.all(
    entries.map(async (file) => {
      const read = await files.readFile(file.id);
      if (file.kind === 'model-preset') {
        const parsed = parseModelPresetsJsonc(read.content, 'DATA_ROOT/config/model-presets.jsonc');
        return {
          targetId: 'model-presets',
          read,
          value: () => readRetainedV1(parsed, (record) => ModelPresetsConfigSchema.parse(record)),
        };
      }
      const parsed = parseJsoncObject(read.content, file.id);
      if (family === 'gateway')
        return { targetId: 'gateway', read, value: () => GatewayConfigSchema.parse(parsed) };
      const authored = readRetainedV1(parsed, (record) =>
        AuthoredProviderProfileSchema.parse(record)
      );
      return { targetId: authored.id, read, value: () => ProviderProfileSchema.parse(authored) };
    })
  );
}

/** Resolves an existing target off Main by its registered identity, never by a caller-chosen path. */
async function sourceAsync(
  owner: {
    readonly files: Pick<CandidateFileService, 'listFiles' | 'readFile'>;
  },
  family: Exclude<CatalogFamily, 'policy'>,
  targetId: string
) {
  const matches = (await catalogFilesAsync(owner, family)).filter(
    (file) => file.targetId === targetId
  );
  const [match] = matches;
  if (!match || matches.length > 1) return fail('configuration_target_not_found');
  return { read: match.read, value: match.value() };
}

/** Lists the targets of a family off Main, or shows the editable fields of one with its exact revision. */
export async function readCatalogConfiguration(
  owner: {
    readonly dataRoot: string;
    readonly actor: Actor;
    readonly files: Pick<CandidateFileService, 'listFiles' | 'readFile'>;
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
    const { read, value } = await sourceAsync(owner, targetFamily, targetId);
    return {
      targetFamily,
      targetId,
      fileId: read.file.id,
      expectedRevision: read.file.revision,
      configuration: project(targetFamily, value, targetId),
    };
  }
  const targets = await catalogFilesAsync(owner, targetFamily);
  return {
    targetFamily,
    targets: targets.map((target) => ({
      targetId: target.targetId,
      fileId: target.read.file.id,
      expectedRevision: target.read.file.revision,
    })),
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
  const { files } = owner;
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
    const current = await findAgentConfiguration(files, targetId);
    if (current.read.file.revision !== expectedRevision) fail('config_revision_conflict');
    const repair = await prepareWorkerGitReadRepair(owner, request, current);
    const restartRequired = await validated(files, current.read.file.id, repair.content);
    return { current, ...repair, restartRequired };
  }

  const { targetFamily, targetId } = request;
  const current = await sourceAsync(owner, targetFamily, targetId);
  if (current.read.file.revision !== request.expectedRevision) fail('config_revision_conflict');
  if (targetFamily === 'gateway' && targetId === 'model-presets') {
    if (current.read.file.id !== 'model-presets.jsonc') fail('configuration_target_not_found');
    const changes = modelPresetsChangeSchema.parse(request.changes);
    const merged = ModelPresetsConfigSchema.parse({ ...current.value, ...changes });
    const content = applyEdits(
      current.read.content,
      modify(current.read.content, ['tiers'], merged.tiers, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      })
    );
    const restartRequired = await validated(files, current.read.file.id, content);
    return {
      current,
      changes,
      content,
      before: project(targetFamily, current.value, targetId),
      after: project(targetFamily, merged, targetId),
      restartRequired,
    };
  }
  const changes: Record<string, unknown> = changeSchemas[targetFamily].parse(request.changes);
  if (Object.keys(changes).length === 0) fail('configuration_changes_required');
  const merged = { ...current.value, ...changes };
  const provider = targetFamily === 'provider' ? ProviderProfileSchema.parse(merged) : null;
  const gateway = GatewayConfigSchema.parse(
    provider ? (await sourceAsync(owner, 'gateway', 'gateway')).value : merged
  );
  // The loader accepts a route without its provider and reports it; a candidate may not make one.
  for (const member of gateway.logicalModels.flatMap(({ routes }) =>
    Array.isArray(routes) ? routes : []
  )) {
    if (!isGatewayConcreteRouteMember(member)) continue;
    const { providerProfileId, providerModel } = member;
    const { models } =
      provider && providerProfileId === targetId
        ? provider
        : ProviderProfileSchema.parse(
            (await sourceAsync(owner, 'provider', providerProfileId)).value
          );
    if (!models.includes(providerModel)) fail('configuration_dependency_unavailable');
  }
  const content = `${JSON.stringify(provider ? writeRetainedV1(provider) : gateway, null, 2)}\n`;
  const restartRequired = await validated(files, current.read.file.id, content);
  return {
    current,
    changes,
    content,
    before: project(targetFamily, current.value, targetId),
    after: project(targetFamily, provider ?? gateway, targetId),
    restartRequired,
  };
}

/** Validates one changed file with the whole configuration, and tells whether it needs a restart. */
async function validated(
  files: CandidateFileService,
  id: string,
  content: string
): Promise<boolean> {
  const validation = await files.validate({ files: [{ id, content }], mode: 'safe' });
  if (!validation.valid) fail('configuration_validation_failed');
  return runtimeConfigCandidateRequiresRestart(validation.plan);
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
