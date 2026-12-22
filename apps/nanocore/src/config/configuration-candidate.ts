import {
  type ConfigurationCandidateArtifact,
  ConfigurationCandidateArtifactSchema,
  type ProposeAdministrationConfigurationRequest,
  ProposeAdministrationConfigurationRequestSchema,
} from '@openkit/app-api-schemas';
import {
  AuthoredAgentConfigSchema,
  AuthoredProviderProfileSchema,
  GatewayConfigSchema,
  GatewayLogicalModelSchema,
  OpenKitConfigSchema,
  ProviderModelMetadataSchema,
  ProviderProfileSchema,
} from '@openkit/config-schema';
import { PolicyDocumentV1Schema, readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import { preparePolicyConfiguration } from '../policy/configuration.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { parseJsoncObject } from './jsonc.js';
import type { RuntimeConfigSnapshot } from './runtime-config.js';
import {
  type AsyncRuntimeConfigFileService,
  type RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
  runtimeConfigCandidateRequiresRestart,
} from './runtime-config-files.js';

/** Sync or off-Main async file reader/validator accepted by async candidate preparation. */
type AsyncCandidateFileService = {
  readonly listFiles: () =>
    | ReturnType<RuntimeConfigFileService['listFiles']>
    | ReturnType<AsyncRuntimeConfigFileService['listFiles']>;
  readonly readFile: (
    id: string
  ) =>
    | ReturnType<RuntimeConfigFileService['readFile']>
    | ReturnType<AsyncRuntimeConfigFileService['readFile']>;
  readonly validate: (
    input: Parameters<RuntimeConfigFileService['validate']>[0]
  ) =>
    | ReturnType<RuntimeConfigFileService['validate']>
    | ReturnType<AsyncRuntimeConfigFileService['validate']>;
};

/** Configuration that a candidate may change through its catalog fields. */
export type CatalogFamily = 'provider' | 'gateway' | 'policy';

/**
 * What the owner of a candidate needs.
 *
 * The caller has admitted `actor` as a deployment administrator, and the authority facts of every
 * Workspace are in place: a Policy candidate is checked against all Workspaces that it names.
 */
export interface ConfigurationCandidateOwner {
  readonly dataRoot: string;
  readonly actor: Actor;
  readonly files: Pick<RuntimeConfigFileService, 'listFiles' | 'readFile' | 'validate'>;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
}

/** Off-Main async variant of ConfigurationCandidateOwner used by serving configuration apply. */
export interface AsyncConfigurationCandidateOwner {
  readonly dataRoot: string;
  readonly actor: Actor;
  readonly files: AsyncCandidateFileService;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
}

/** Where the immutable text of a candidate was stored. */
export interface PublishedCandidate {
  readonly artifactId: string;
  readonly artifactVersion: 1;
  readonly contentDigest: string;
}

const APPLY_COMMAND = 'administration.configuration.apply';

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
  policy: z.strictObject({ proposed: PolicyDocumentV1Schema, rationale: z.string().min(1) }),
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
function project(family: CatalogFamily, value: object): Record<string, unknown> {
  if (family === 'policy') return { ...PolicyDocumentV1Schema.parse(value) };
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => Object.hasOwn(changeSchemas[family].shape, key))
  );
}

/** Synchronous file owner subset for synchronous catalog/agent lookups. */
type SyncCandidateFiles = Pick<RuntimeConfigFileService, 'listFiles' | 'readFile'>;

/** Finds one registered Agent by its identity, with the text and the revision of the same read. */
export function findAgentConfiguration(files: SyncCandidateFiles, agentId: string) {
  const matches = files
    .listFiles()
    .files.filter((file) => file.kind === 'agent')
    .flatMap((file) => {
      const read = files.readFile(file.id);
      const authored = parseJsoncObject(read.content, file.id);
      const parsed = AuthoredAgentConfigSchema.safeParse(authored);
      return parsed.success && parsed.data.id === agentId
        ? [{ read, authored, value: parsed.data }]
        : [];
    });
  const [match] = matches;
  return match && matches.length === 1 ? match : fail('configuration_target_not_found');
}

/** Lists the files of one catalog family with the identity that a caller may name. */
function catalogFiles(
  { files }: { readonly files: SyncCandidateFiles },
  family: 'provider' | 'gateway'
) {
  return files
    .listFiles()
    .files.filter((file) => file.kind === family)
    .map((file) => {
      const read = files.readFile(file.id);
      const parsed = parseJsoncObject(read.content, file.id);
      if (family === 'gateway')
        return { targetId: 'gateway', read, value: () => GatewayConfigSchema.parse(parsed) };
      const authored = readRetainedV1(parsed, (record) =>
        AuthoredProviderProfileSchema.parse(record)
      );
      return { targetId: authored.id, read, value: () => ProviderProfileSchema.parse(authored) };
    });
}

/** Async sibling for off-Main candidate preparation. */
async function catalogFilesAsync(
  { files }: Pick<AsyncConfigurationCandidateOwner, 'files'>,
  family: 'provider' | 'gateway'
) {
  const listed = await files.listFiles();
  const entries = listed.files.filter((file) => file.kind === family);
  return await Promise.all(
    entries.map(async (file) => {
      const read = await files.readFile(file.id);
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

/** Finds an existing target by its registered identity, never by a path that the caller chose. */
function source(
  owner: { readonly files: SyncCandidateFiles },
  family: CatalogFamily,
  targetId: string
) {
  if (family === 'policy') {
    if (targetId !== 'server') fail('configuration_target_not_found');
    const read = owner.files.readFile('server.jsonc');
    const config = readRetainedV1(parseJsoncObject(read.content, 'server.jsonc'), (record) =>
      OpenKitConfigSchema.parse(record)
    );
    return {
      read,
      value: PolicyDocumentV1Schema.parse(config.policy?.mediation ?? EMPTY_POLICY_DOCUMENT),
    };
  }
  const matches = catalogFiles(owner, family).filter((file) => file.targetId === targetId);
  const [match] = matches;
  if (!match || matches.length > 1) return fail('configuration_target_not_found');
  return { read: match.read, value: match.value() };
}

/** Async sibling that resolves targets through off-Main file reads when supplied. */
async function sourceAsync(
  owner: Pick<AsyncConfigurationCandidateOwner, 'files'>,
  family: CatalogFamily,
  targetId: string
) {
  if (family === 'policy') {
    if (targetId !== 'server') fail('configuration_target_not_found');
    const read = await owner.files.readFile('server.jsonc');
    const config = readRetainedV1(parseJsoncObject(read.content, 'server.jsonc'), (record) =>
      OpenKitConfigSchema.parse(record)
    );
    return {
      read,
      value: PolicyDocumentV1Schema.parse(config.policy?.mediation ?? EMPTY_POLICY_DOCUMENT),
    };
  }
  const matches = (await catalogFilesAsync(owner, family)).filter(
    (file) => file.targetId === targetId
  );
  const [match] = matches;
  if (!match || matches.length > 1) return fail('configuration_target_not_found');
  return { read: match.read, value: match.value() };
}

/** Lists the targets of a family, or shows the editable fields of one with its exact revision. */
export function readCatalogConfiguration(
  owner: { readonly files: SyncCandidateFiles },
  targetFamily: CatalogFamily,
  targetId?: string
) {
  if (targetId) {
    const { read, value } = source(owner, targetFamily, targetId);
    return {
      targetFamily,
      targetId,
      expectedRevision: read.file.revision,
      configuration: project(targetFamily, value),
    };
  }
  const targets =
    targetFamily === 'policy'
      ? [{ targetId: 'server', read: source(owner, 'policy', 'server').read }]
      : catalogFiles(owner, targetFamily);
  return {
    targetFamily,
    targets: targets.map((target) => ({
      targetId: target.targetId,
      expectedRevision: target.read.file.revision,
    })),
  };
}

/** Describes the changes that a candidate of this family may contain. */
export function catalogChangeSchema(targetFamily: CatalogFamily) {
  return {
    targetFamily,
    schema: z.toJSONSchema(changeSchemas[targetFamily], {
      override: ({ zodSchema, jsonSchema }) => {
        if (!(zodSchema instanceof z.ZodObject)) return;
        // A field that is always refused is not offered.
        for (const [name, field] of Object.entries(zodSchema.shape)) {
          if (field instanceof z.ZodOptional && field.unwrap() instanceof z.ZodNever)
            delete jsonSchema.properties?.[name];
        }
      },
    }),
    operation: 'update',
    excludedFields: [
      'credentials',
      'extensions',
      'endpoint',
      ...(targetFamily === 'policy' ? [] : ['policy']),
    ],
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
  owner: ConfigurationCandidateOwner | AsyncConfigurationCandidateOwner,
  request: ProposeAdministrationConfigurationRequest | ConfigurationCandidateArtifact
) {
  const { files } = owner;
  if (request.targetFamily === 'policy')
    return await preparePolicyConfiguration({
      request,
      actor: owner.actor,
      coreDb: { dataRoot: owner.dataRoot },
      files,
      loadedPolicy: owner.runtimeConfig().openKitConfig.policy?.mediation,
      ...('policyProposal' in request ? { candidate: request.policyProposal } : {}),
    });
  // The repair of a Worker's Git read needs the package of its failed Turn, which has no reader yet.
  if (request.targetFamily === 'agent') return fail('configuration_failure_unproved');

  const { targetFamily, targetId } = request;
  const current = await sourceAsync(owner, targetFamily, targetId);
  if (current.read.file.revision !== request.expectedRevision) fail('config_revision_conflict');
  const changes: Record<string, unknown> = changeSchemas[targetFamily].parse(request.changes);
  if (Object.keys(changes).length === 0) fail('configuration_changes_required');
  const merged = { ...current.value, ...changes };
  const provider = targetFamily === 'provider' ? ProviderProfileSchema.parse(merged) : null;
  const gateway = GatewayConfigSchema.parse(
    provider ? (await sourceAsync(owner, 'gateway', 'gateway')).value : merged
  );
  // The loader accepts a route without its provider and reports it; a candidate may not make one.
  for (const { providerProfileId, providerModel } of gateway.logicalModels.flatMap(
    ({ routes }) => routes
  )) {
    const { models } =
      provider && providerProfileId === targetId
        ? provider
        : ProviderProfileSchema.parse(
            (await sourceAsync(owner, 'provider', providerProfileId)).value
          );
    if (!models.includes(providerModel)) fail('configuration_dependency_unavailable');
  }
  const content = `${JSON.stringify(provider ? writeRetainedV1(provider) : gateway, null, 2)}\n`;
  const validation = await files.validate({
    files: [{ id: current.read.file.id, content }],
    mode: 'safe',
  });
  if (!validation.valid) fail('configuration_validation_failed');
  return {
    current,
    changes,
    content,
    before: project(targetFamily, current.value),
    after: project(targetFamily, provider ?? gateway),
    restartRequired: runtimeConfigCandidateRequiresRestart(validation.plan),
  };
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
  const prepared = await prepareConfigurationCandidate(owner, request);
  const preview = ConfigurationCandidateArtifactSchema.parse({
    ...request,
    changes: prepared.changes,
    kind: 'administration-configuration-candidate',
    before: prepared.before,
    after: prepared.after,
    restartRequired: prepared.restartRequired,
    command: APPLY_COMMAND,
    operation: 'update',
    ...('policyProposal' in prepared ? { policyProposal: prepared.policyProposal } : {}),
    ...('warnings' in prepared && prepared.warnings.length > 0
      ? { warnings: prepared.warnings }
      : {}),
  });
  const candidate = await publish(JSON.stringify(preview));
  return {
    candidate,
    preview,
    ...('plan' in prepared ? { plan: prepared.plan } : {}),
    confirmation: { action: APPLY_COMMAND, contentDigest: candidate.contentDigest },
  };
}
