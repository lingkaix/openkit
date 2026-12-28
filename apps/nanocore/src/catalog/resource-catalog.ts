import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { McpBindingMutationResponse } from '@openkit/app-api-schemas';
import {
  type CatalogProducer,
  type CatalogTargetKey,
  CatalogTargetKeySchema,
  type CatalogTargetKind,
  digestMcpConfig,
  digestOpenKitTree,
  EMPTY_RESOURCE_CATALOG,
  hashOpenKitTreeEntries,
  isKnownMcpPersonActionEffect,
  type LightAppDefinitionVersionRecord,
  type McpBindingRecord,
  type McpConfigVersionRecord,
  McpHttpDeclarationSchema,
  type McpPersonActionEffect,
  type McpPersonActionsReader,
  type McpValidatedDeclaration,
  mcpCatalogContainsRawSecret,
  type OpenKitTreeEntry,
  type PluginInstallationRecord,
  type PluginVersionRecord,
  parseResourceCatalogDocument,
  type ResourceCatalogDocument,
  ResourceCatalogDocumentViewSchema,
  ResourceCatalogIdSchema,
  type SkillCandidateDecisionContext,
  type SkillCandidateRecord,
  SkillCandidateRecordSchema,
  SkillEntryRecordSchema,
  type SkillVersionRecord,
  SkillVersionRecordSchema,
  type WorkspaceMcpServer,
  type WorkspaceMcpServerCatalog,
  WorkspaceMcpServerSchema,
} from '@openkit/config-schema';
import {
  type AnyConnectorConnection,
  AnyConnectorConnectionSchema,
  type ConnectorSelection,
  isGeneralConnectorConnection,
  isGeneralConnectorDeclaration,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { allocateEntityId, canonicalJsonText, compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { LightAppSchemaInputSchema } from '@openkit/protocol/retained';
import {
  assertCanonicalDirectory,
  directoryContainsFiles,
  ensureCanonicalDirectory,
  materializePrivateTreeSync,
  materializeSnapshot,
  removeCanonicalTreeSync,
} from '@openkit/storage';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { ZodError, z } from 'zod';
import { writeFileAtomic } from '../storage/atomic-file-write.js';
import { ensureWorkspaceLayout, resolveDataRootPath } from '../storage/fs-layout.js';
import { actionRegistry } from './action-registry.js';
import {
  CatalogInputError,
  type CatalogTreeFile,
  treeFilesToEntries,
  validateCatalogTree,
} from './catalog-tree.js';
import {
  compileGeneralConnector,
  computeConnectorProposalDigest,
  retainedGeneralConnectorDigest,
  validateGeneralConnectorConnection,
} from './connector-compiler.js';
import {
  type ActionClassEntry,
  evaluateSupplyRestrictionHold,
  mcpRestrictionHold,
  type SupplyPolicyRestrictionFact,
} from './restriction-hold.js';

export { CatalogInputError, type CatalogTreeFile, validateCatalogTree } from './catalog-tree.js';

import { parseEcosystemSkillHeader, SkillSourceInputError } from './skill-source.js';

/** Compare-and-set failure against the catalog revision. */
export class CatalogConflictError extends Error {
  public constructor(message = 'Resource catalog revision conflict.') {
    super(message);
    this.name = 'CatalogConflictError';
  }
}

/** Structural validation failure for a proposed MCP binding, excluding retained-record reads. */
export class McpBindingValidationError extends Error {
  /** Request-derived effective-entry validation detail for the update-binding route. */
  public readonly validationError: ZodError;

  public constructor(validationError: ZodError) {
    super('Invalid MCP binding.', { cause: validationError });
    this.name = 'McpBindingValidationError';
    this.validationError = validationError;
  }
}

/** Missing catalog resource. */
export class CatalogNotFoundError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CatalogNotFoundError';
  }
}

/** Metadata remains retained but its exact installed payload is unavailable. */
export class CatalogContentUnavailableError extends CatalogNotFoundError {
  public constructor(message: string) {
    super(message);
    this.name = 'CatalogContentUnavailableError';
  }
}

/** Catalog authority is missing or contradictory after publication. */
export class CatalogIntegrityError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CatalogIntegrityError';
  }
}

/** Catalog mutation requires deployment-admin host-execution authority. */
export class CatalogForbiddenError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CatalogForbiddenError';
  }
}

/** Exact reference causes that prevent physical Skill content deletion. */
export class CatalogRetentionError extends Error {
  public constructor(public readonly references: readonly string[]) {
    super(`Skill content is retained: ${references.join(', ')}`);
    this.name = 'CatalogRetentionError';
  }
}

/**
 * Checks every retained template and reference before reading or publishing the shared catalog.
 * This does not inspect or change any live app database.
 *
 * @param catalog Same-owner catalog, including preserved descriptive annotations.
 * @throws CatalogIntegrityError for an invalid definition, digest, reference or parent cycle.
 */
export function validateLightAppDefinitionCatalog(catalog: ResourceCatalogDocument): void {
  const { entries, versions, pins } = catalog.lightApps;
  const identities = new Map(entries.map((entry) => [entry.id, entry]));
  const history = new Map(
    versions.map((version) => [`${version.entryId}/${version.digest}`, version])
  );
  if (
    identities.size !== entries.length ||
    history.size !== versions.length ||
    new Set(pins.map((pin) => pin.entryId)).size !== pins.length
  ) {
    throw new CatalogIntegrityError('Light App definition catalog contains duplicate identities.');
  }
  for (const version of versions) {
    try {
      const definition: unknown = JSON.parse(version.definitionJson);
      const parsed = LightAppSchemaInputSchema.parse(definition);
      // Authoring may omit an empty list; retained canonical bytes must already contain it.
      if (!Object.hasOwn(parsed, 'references')) {
        throw new Error('Retained Light App definitions require an explicit references list.');
      }
      if (
        canonicalJsonText(definition) !== version.definitionJson ||
        `sha256:${createHash('sha256').update(version.definitionJson, 'utf8').digest('hex')}` !==
          version.digest
      ) {
        throw new Error('Definition JSON or digest is not canonical.');
      }
    } catch (error) {
      throw new CatalogIntegrityError(
        `Light App definition integrity failed: ${version.entryId}/${version.digest}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
    if (!identities.has(version.entryId))
      throw new CatalogIntegrityError(`Light App definition entry is missing: ${version.entryId}`);
    const seen = new Set<string>();
    let ancestor: LightAppDefinitionVersionRecord | undefined = version;
    while (ancestor) {
      if (seen.has(ancestor.digest))
        throw new CatalogIntegrityError(
          `Light App definition parent cycle: ${version.entryId}/${version.digest}`
        );
      seen.add(ancestor.digest);
      if (ancestor.parentDigest === null) break;
      const parent: LightAppDefinitionVersionRecord | undefined = history.get(
        `${version.entryId}/${ancestor.parentDigest}`
      );
      if (!parent)
        throw new CatalogIntegrityError(
          `Light App definition parent is missing: ${version.entryId}/${ancestor.parentDigest}`
        );
      ancestor = parent;
    }
  }
  for (const entry of entries) {
    if (entry.currentDigest !== null && !history.has(`${entry.id}/${entry.currentDigest}`)) {
      throw new CatalogIntegrityError(
        `Light App definition default is missing: ${entry.id}/${entry.currentDigest}`
      );
    }
  }
  for (const pin of pins) {
    if (!history.has(`${pin.entryId}/${pin.digest}`))
      throw new CatalogIntegrityError(
        `Light App definition pin is missing: ${pin.entryId}/${pin.digest}`
      );
  }
}

/** One stable Supply target identity tracked by per-target publication proofs. */
export interface CatalogTargetRef {
  readonly targetKind: CatalogTargetKind;
  readonly targetId: string;
}

/** Admission Audit stamp recorded on `catalog.json` for every target touched by a publication. */
export interface CatalogPublicationAuditStamp {
  readonly admissionAuditEventId: string;
  readonly targets: readonly CatalogTargetRef[];
}

/** Returns the validated stable `publicationAuditRefs` key for one Supply target. */
export function catalogTargetKey(target: CatalogTargetRef): CatalogTargetKey {
  return CatalogTargetKeySchema.parse(`${target.targetKind}:${target.targetId}`);
}

/** Validated descriptive-extension-free catalog view reused across per-target digest checks. */
export type CatalogDigestView = z.output<typeof ResourceCatalogDocumentViewSchema>;

/** Validates and projects one catalog document once for repeated `computeCatalogTargetDigest` calls. */
export function prepareCatalogDigestView(catalog: ResourceCatalogDocument): CatalogDigestView {
  return ResourceCatalogDocumentViewSchema.parse(catalog);
}

/**
 * Computes the canonical SHA-256 digest (`sha256:<hex>`) of one target inside a validated
 * catalog document. Covers the target key, owner scope, complete entry, sorted version set,
 * complete binding/pin/connection/disabled state, and explicit absent/removed states while
 * excluding document revision, `publicationAuditRefs`, unrelated targets, and descriptive
 * extensions. Never copies raw secret material.
 */
export function computeCatalogTargetDigest(
  catalog: ResourceCatalogDocument,
  owner: ResourceCatalogOwner,
  target: CatalogTargetRef,
  preparedView?: CatalogDigestView
): string {
  const view = preparedView ?? prepareCatalogDigestView(catalog);
  const ownerKey =
    owner.kind === 'server'
      ? { kind: 'server' as const }
      : { kind: 'workspace' as const, workspaceId: owner.workspaceId };
  const targetKey = catalogTargetKey(target);

  switch (target.targetKind) {
    case 'skill': {
      const entry = view.skills.entries.find((item) => item.id === target.targetId) ?? null;
      const versions = view.skills.versions
        .filter((item) => item.entryId === target.targetId)
        .sort((a, b) => compareCodeUnits(a.digest, b.digest));
      const pin = view.skills.pins.find((item) => item.entryId === target.targetId) ?? null;
      return `sha256:${sha256CanonicalJson({
        version: 1,
        owner: ownerKey,
        targetKey,
        targetKind: 'skill',
        targetId: target.targetId,
        entry,
        versions,
        pin,
      })}`;
    }
    case 'skill-candidate': {
      const candidate = view.skills.candidates.find((item) => item.id === target.targetId) ?? null;
      return `sha256:${sha256CanonicalJson({
        version: 1,
        owner: ownerKey,
        targetKey,
        targetKind: 'skill-candidate',
        targetId: target.targetId,
        candidate,
      })}`;
    }
    case 'mcp': {
      const entry = view.mcp.entries.find((item) => item.id === target.targetId) ?? null;
      const versions = view.mcp.versions
        .filter((item) => item.entryId === target.targetId)
        .sort((a, b) => compareCodeUnits(a.digest, b.digest));
      const binding = view.mcp.bindings.find((item) => item.entryId === target.targetId) ?? null;
      return `sha256:${sha256CanonicalJson({
        version: 1,
        owner: ownerKey,
        targetKey,
        targetKind: 'mcp',
        targetId: target.targetId,
        entry,
        versions,
        binding,
      })}`;
    }
    case 'shared-mcp-disable': {
      const disabled = view.mcp.disabledServerIds.includes(target.targetId);
      return `sha256:${sha256CanonicalJson({
        version: 1,
        owner: ownerKey,
        targetKey,
        targetKind: 'shared-mcp-disable',
        targetId: target.targetId,
        disabled,
      })}`;
    }
    case 'plugin': {
      const entry = view.plugins.entries.find((item) => item.id === target.targetId) ?? null;
      const versions = view.plugins.versions
        .filter((item) => item.entryId === target.targetId)
        .sort((a, b) => compareCodeUnits(a.digest, b.digest));
      const installation =
        view.plugins.installations.find((item) => item.pluginId === target.targetId) ?? null;
      return `sha256:${sha256CanonicalJson({
        version: 1,
        owner: ownerKey,
        targetKey,
        targetKind: 'plugin',
        targetId: target.targetId,
        entry,
        versions,
        installation,
      })}`;
    }
    case 'connector': {
      const entry = view.connectors?.entries.find((item) => item.id === target.targetId) ?? null;
      const versions = (view.connectors?.versions ?? [])
        .filter((item) => item.entryId === target.targetId)
        .sort((a, b) => compareCodeUnits(a.digest, b.digest));
      return `sha256:${sha256CanonicalJson({
        version: 1,
        owner: ownerKey,
        targetKey,
        targetKind: 'connector',
        targetId: target.targetId,
        entry,
        versions,
      })}`;
    }
  }
}

function mergePublicationAuditRefs(
  current: ResourceCatalogDocument['publicationAuditRefs'],
  candidate: ResourceCatalogDocument['publicationAuditRefs'],
  stamp?: CatalogPublicationAuditStamp | undefined
): Record<CatalogTargetKey, string> | undefined {
  const merged = new Map<CatalogTargetKey, string>();
  for (const source of [current, candidate]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) {
        merged.set(CatalogTargetKeySchema.parse(key), value);
      }
    }
  }
  if (stamp) {
    for (const target of stamp.targets) {
      merged.set(catalogTargetKey(target), stamp.admissionAuditEventId);
    }
  }
  if (merged.size === 0) return undefined;
  const sortedEntries = [...merged.entries()].sort(([a], [b]) => compareCodeUnits(a, b));
  return Object.fromEntries(sortedEntries) as Record<CatalogTargetKey, string>;
}

type ConnectorCatalog = NonNullable<ResourceCatalogDocument['connectors']>;

/** Validate every retained digest and the complete scoped selection before exposing any entry. */
function validateConnectors(catalog: ResourceCatalogDocument, owner: ResourceCatalogOwner) {
  const group = catalog.connectors;
  if (!group) return;
  const entries = new Set(group.entries.map((entry) => entry.id));
  const history = new Set<string>();
  if (entries.size !== group.entries.length)
    throw new CatalogIntegrityError('Duplicate connector entry.');
  for (const version of group.versions) {
    const key = `${version.entryId}/${version.digest}`;
    if (
      !entries.has(version.entryId) ||
      history.has(key) ||
      (isGeneralConnectorDeclaration(version.declaration)
        ? retainedGeneralConnectorDigest(version.declaration)
        : actionRegistry.compileConnector(version.declaration).digest) !== version.digest
    )
      throw new CatalogIntegrityError('Invalid retained connector version.');
    history.add(key);
  }
  for (const entry of group.entries) {
    const { binding, currentDigest } = entry;
    if (
      (currentDigest === null) !== (binding === null) ||
      (currentDigest !== null && !history.has(`${entry.id}/${currentDigest}`)) ||
      (entry.removed && binding?.enabled) ||
      (owner.kind === 'workspace' &&
        binding?.connection.workspaceIds.some((id) => id !== owner.workspaceId))
    )
      throw new CatalogIntegrityError('Invalid scoped connector selection.');
  }
}

type ConnectorPublishInput = {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly owner: ResourceCatalogOwner;
  readonly expectedRevision: number;
  readonly entryId: string;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
} & (
  | {
      kind: 'stage';
      declaration: unknown;
      /** Optional exact proposal verification (`Design §4.4`): refuses if endpoint or bytes differ. */
      expectedProposalDigest?: string | undefined;
      proposedEndpoint?: string | undefined;
    }
  | {
      kind: 'select';
      versionDigest: string;
      expectedProposalDigest?: string | undefined;
      connection: AnyConnectorConnection;
      authorize: (selection: ConnectorSelection) => boolean;
      /** Optional Policy restriction facts for Answer §6.3 hold enforcement. */
      policyRestrictions?: readonly SupplyPolicyRestrictionFact[] | undefined;
      /** Optional confirmed version headers matching compiled declaration (`Answer §9`). */
      confirmedVersionHeaders?:
        | readonly { readonly name: string; readonly value: string }[]
        | undefined;
      /** Test-only opt-in for synthetic loopback HTTP endpoints; production always enforces public hosts. */
      allowLoopbackForTest?: boolean | undefined;
    }
  | { kind: 'disable' | 'remove' }
);

/** Validates connector catalog mutation preconditions and computes the next catalog without writing files. */
function prepareConnectorPublication(input: ConnectorPublishInput): {
  readonly catalog: ResourceCatalogDocument;
  readonly versionDigest?: string;
} {
  const { dataRoot, owner, expectedRevision, entryId } = input;
  const catalog = input.baseCatalog ?? readResourceCatalog(dataRoot, owner);
  if (catalog.revision !== expectedRevision) throw new CatalogConflictError();
  const connectors: ConnectorCatalog = structuredClone(
    catalog.connectors ?? { entries: [], versions: [] }
  );
  let entry = connectors.entries.find((item) => item.id === entryId);
  if (entry?.removed) throw new CatalogForbiddenError('Removed connector.');
  let versionDigest: string | undefined;
  if (input.kind === 'stage') {
    const version = actionRegistry.compileConnector(input.declaration);
    if (input.expectedProposalDigest !== undefined) {
      if (
        !isGeneralConnectorDeclaration(version.declaration) ||
        input.proposedEndpoint === undefined
      ) {
        throw new CatalogConflictError(
          'Proposal digest verification requires a general connector declaration and proposedEndpoint.'
        );
      }
      const actualProposalDigest = computeConnectorProposalDigest({
        entryId,
        endpoint: input.proposedEndpoint,
        declaration: version.declaration,
      });
      if (actualProposalDigest !== input.expectedProposalDigest) {
        throw new CatalogConflictError(
          'Connector proposal digest does not match the reviewed document.'
        );
      }
    }
    versionDigest = version.digest;
    if (!entry) {
      entry = { id: entryId, removed: false, currentDigest: null, binding: null };
      connectors.entries.push(entry);
    }
    if (!connectors.versions.some((v) => v.entryId === entryId && v.digest === version.digest))
      connectors.versions.push({ ...version, entryId, createdAt: new Date().toISOString() });
  } else {
    if (!entry) throw new CatalogNotFoundError('Missing connector.');
    if (input.kind === 'select') {
      const source = connectors.versions.find(
        (v) => v.entryId === entryId && v.digest === input.versionDigest
      );
      if (!source) throw new CatalogNotFoundError('Missing connector version.');
      const version = actionRegistry.compileConnector(source.declaration);
      versionDigest = version.digest;
      const connection = AnyConnectorConnectionSchema.parse(input.connection);
      if (isGeneralConnectorDeclaration(version.declaration)) {
        if (!isGeneralConnectorConnection(connection)) {
          throw new CatalogInputError(
            'General connector declaration requires a general http-openapi connection.'
          );
        }
        validateGeneralConnectorConnection(version.declaration, connection, {
          allowLoopbackForTest: input.allowLoopbackForTest,
        });
        if (
          input.expectedProposalDigest !== undefined &&
          input.expectedProposalDigest !==
            computeConnectorProposalDigest({
              entryId,
              endpoint: connection.endpoint,
              declaration: version.declaration,
            })
        ) {
          throw new CatalogConflictError(
            'Connector destination or declaration differs from the reviewed proposal.'
          );
        }
        const compiled = compileGeneralConnector(version.declaration);
        const requiredVersionHeaders = compiled.actions.flatMap((a) => a.versionHeaders);
        if (
          input.expectedProposalDigest !== undefined &&
          requiredVersionHeaders.length &&
          !input.confirmedVersionHeaders
        ) {
          throw new CatalogForbiddenError(
            'Confirm the reviewed version headers before activation.'
          );
        }
        if (input.confirmedVersionHeaders !== undefined) {
          const confirmedSet = new Set(
            input.confirmedVersionHeaders.map((h) => `${h.name.toLowerCase()}=${h.value}`)
          );
          const expected = new Set(
            requiredVersionHeaders.map((h) => `${h.name.toLowerCase()}=${h.value}`)
          );
          if (confirmedSet.size !== expected.size)
            throw new CatalogForbiddenError('Version headers differ from the reviewed proposal.');
          for (const vh of requiredVersionHeaders) {
            if (!confirmedSet.has(`${vh.name.toLowerCase()}=${vh.value}`)) {
              throw new CatalogForbiddenError(
                `Version header ${vh.name}=${vh.value} requires explicit administrator confirmation.`
              );
            }
          }
        }
      } else if (isGeneralConnectorConnection(connection)) {
        throw new CatalogInputError(
          'Legacy connector declaration requires a legacy connector connection.'
        );
      }
      if (input.policyRestrictions && input.policyRestrictions.length > 0) {
        const currentEntry = entry;
        const previousVersion = currentEntry.currentDigest
          ? connectors.versions.find(
              (v) => v.entryId === entryId && v.digest === currentEntry.currentDigest
            )
          : undefined;
        const toClassEntries = (decl: typeof version.declaration): ActionClassEntry[] =>
          decl.actions.map((a) => ({ id: a.id, effect: a.effect }));
        const keptHistoricalActions = connectors.versions
          .filter((v) => v.entryId === entryId)
          .flatMap((v) => toClassEntries(v.declaration));
        const previousWorkspaceIds =
          entry.binding?.enabled && !entry.removed ? entry.binding.connection.workspaceIds : [];
        const hold = evaluateSupplyRestrictionHold({
          sourceKind: 'connector',
          sourceScope: owner,
          sourceId: entryId,
          affectedWorkspaceIds: connection.workspaceIds,
          previousWorkspaceIds,
          previousActions: previousVersion ? toClassEntries(previousVersion.declaration) : [],
          keptHistoricalActions,
          nextActions: toClassEntries(version.declaration),
          restrictions: input.policyRestrictions,
        });
        if (hold.held) {
          throw new CatalogForbiddenError(
            `Connector selection held by Policy restrictions: ${hold.affectedRestrictions
              .filter((r) => r.holdsSelection)
              .map((r) => r.statementId)
              .join(', ')}`
          );
        }
      }
      if (
        (owner.kind === 'workspace' &&
          connection.workspaceIds.some((id) => id !== owner.workspaceId)) ||
        input.authorize({
          owner: { ...owner },
          entryId,
          version,
          connection: structuredClone(connection),
        }) !== true
      )
        throw new CatalogForbiddenError('Connector selection is not authorized.');
      // Any change to version, enabled state, or connection bumps binding revision so switching
      // A -> B -> A invalidates every pending call or consent.
      const previous = entry.binding;
      if (
        !previous?.enabled ||
        entry.currentDigest !== version.digest ||
        canonicalJsonText(previous.connection) !== canonicalJsonText(connection)
      )
        entry.binding = { enabled: true, connection, revision: (previous?.revision ?? 0) + 1 };
      entry.currentDigest = version.digest;
    } else {
      if (entry.binding?.enabled) {
        entry.binding.enabled = false;
        entry.binding.revision++;
      }
      if (input.kind === 'remove') entry.removed = true;
    }
  }
  return {
    catalog: { ...catalog, connectors },
    ...(versionDigest !== undefined ? { versionDigest } : {}),
  };
}

/** Validates connector publication preconditions without publishing the catalog. */
function inspectConnectorPublish(input: ConnectorPublishInput): {
  readonly versionDigest?: string;
} {
  const { versionDigest } = prepareConnectorPublication(input);
  return versionDigest !== undefined ? { versionDigest } : {};
}

/** Keep the reviewed source and Connection in the same publication. No network or Vault material is involved. */
function publishConnector(input: ConnectorPublishInput) {
  const prepared = prepareConnectorPublication(input);
  if (input.persist === false) {
    return {
      ...prepared.catalog,
      ...(prepared.versionDigest !== undefined ? { versionDigest: prepared.versionDigest } : {}),
    };
  }
  const published = publishResourceCatalog({
    dataRoot: input.dataRoot,
    owner: input.owner,
    expectedRevision: input.expectedRevision,
    catalog: prepared.catalog,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'connector', targetId: input.entryId }],
          },
        }
      : {}),
  });
  return {
    ...published,
    ...(prepared.versionDigest !== undefined ? { versionDigest: prepared.versionDigest } : {}),
  };
}

export const connectorCatalog = { ...actionRegistry, inspectConnectorPublish, publishConnector };

/** Reads retained history at its trusted owner; scope never comes from a projected binding. */
function readResourceCatalog(
  dataRoot: string,
  owner: ResourceCatalogOwner
): ResourceCatalogDocument {
  return readResourceCatalogAt(resourceCatalogDocumentPath(dataRoot, owner), owner);
}

/** Reads a catalog from the file that holds it, so that a copy is read as the original is. */
export function readResourceCatalogAt(
  path: string,
  owner: ResourceCatalogOwner
): ResourceCatalogDocument {
  if (existsSync(path)) {
    const catalog = parseResourceCatalogDocument(JSON.parse(readFileSync(path, 'utf8')));
    assertCatalogScope(catalog, owner);
    validateLightAppDefinitionCatalog(catalog);
    validateConnectors(catalog, owner);
    return catalog;
  }
  if (catalogHasPublishedResidue(dirname(path))) {
    throw new CatalogIntegrityError('Catalog authority is missing after publication.');
  }
  return { ...EMPTY_RESOURCE_CATALOG, scope: owner.kind };
}

/** Parses and validates one pre-read resource catalog JSON text without touching the filesystem. */
export function parseLoadedResourceCatalogText(
  raw: string,
  owner: ResourceCatalogOwner
): ResourceCatalogDocument {
  const catalog = parseResourceCatalogDocument(JSON.parse(raw));
  assertCatalogScope(catalog, owner);
  validateLightAppDefinitionCatalog(catalog);
  validateConnectors(catalog, owner);
  return ResourceCatalogDocumentViewSchema.parse(catalog);
}

/** Reads known catalog fields without forwarding retained descriptive additions into effects. */
export function loadResourceCatalog(
  dataRoot: string,
  owner: ResourceCatalogOwner
): ResourceCatalogDocument {
  return ResourceCatalogDocumentViewSchema.parse(readResourceCatalog(dataRoot, owner));
}

/** Loads the Workspace catalog used by Skill and plugin consumers. */
export function loadWorkspaceResourceCatalog(
  dataRoot: string,
  workspaceId: string
): ResourceCatalogDocument {
  return loadResourceCatalog(dataRoot, { kind: 'workspace', workspaceId });
}

/** Reads owned history for Workspace-only Skill, plugin and Light App mutations. */
export function readWorkspaceResourceCatalog(
  dataRoot: string,
  workspaceId: string
): ResourceCatalogDocument {
  return readResourceCatalog(dataRoot, { kind: 'workspace', workspaceId });
}

interface ResourceCatalogPublication {
  readonly catalog: ResourceCatalogDocument;
  readonly expectedRevision: number;
  readonly owner: ResourceCatalogOwner;
  readonly publicationAudit?: CatalogPublicationAuditStamp | undefined;
}

function publishResourceCatalog(
  input: ResourceCatalogPublication & { readonly dataRoot: string }
): ResourceCatalogDocument {
  return publishResourceCatalogAt(resourceCatalogDocumentPath(input.dataRoot, input.owner), input);
}

/** The single revision-protected catalog writer. A restore uses it for its private copy. */
export function publishResourceCatalogAt(
  path: string,
  input: ResourceCatalogPublication
): ResourceCatalogDocument {
  // First publication follows immutable payload installation. Existing mutators read authority before installing those payloads.
  const current =
    !existsSync(path) && input.expectedRevision === 0
      ? { ...EMPTY_RESOURCE_CATALOG, scope: input.owner.kind }
      : readResourceCatalogAt(path, input.owner);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  assertCatalogScope(input.catalog, input.owner);
  const publicationAuditRefs = mergePublicationAuditRefs(
    current.publicationAuditRefs,
    input.catalog.publicationAuditRefs,
    input.publicationAudit
  );
  const { publicationAuditRefs: _ignoredRefs, ...catalogWithoutRefs } = input.catalog;
  const next = parseResourceCatalogDocument({
    ...catalogWithoutRefs,
    ...(publicationAuditRefs ? { publicationAuditRefs } : {}),
    revision: current.revision + 1,
  });
  validateLightAppDefinitionCatalog(current);
  validateLightAppDefinitionCatalog(next);
  validateConnectors(next, input.owner);
  ensureCanonicalDirectory(dirname(path), 0o777);
  writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
  const readBack = readResourceCatalogAt(path, input.owner);
  if (readBack.revision !== next.revision) {
    throw new CatalogIntegrityError('Catalog publication read-back revision mismatch.');
  }
  const readBackView = prepareCatalogDigestView(readBack);
  if (input.publicationAudit) {
    const nextView = prepareCatalogDigestView(next);
    for (const target of input.publicationAudit.targets) {
      const key = catalogTargetKey(target);
      if (readBack.publicationAuditRefs?.[key] !== input.publicationAudit.admissionAuditEventId) {
        throw new CatalogIntegrityError(
          `Catalog publication read-back marker mismatch for ${key}.`
        );
      }
      if (
        computeCatalogTargetDigest(readBack, input.owner, target, readBackView) !==
        computeCatalogTargetDigest(next, input.owner, target, nextView)
      ) {
        throw new CatalogIntegrityError(
          `Catalog publication read-back target digest mismatch for ${key}.`
        );
      }
    }
  }
  return readBackView;
}

/** Writes a Workspace catalog after its Skill or plugin payloads exist. */
export function publishWorkspaceResourceCatalog(input: {
  readonly catalog: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly expectedRevision: number;
  readonly publicationAudit?: CatalogPublicationAuditStamp | undefined;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  return publishResourceCatalog({
    ...input,
    owner: { kind: 'workspace', workspaceId: input.workspaceId },
  });
}

/** Enforces the closed owner and selection semantics at both read and write boundaries. */
function assertCatalogScope(catalog: ResourceCatalogDocument, owner: ResourceCatalogOwner): void {
  if (
    catalog.scope !== owner.kind ||
    (owner.kind === 'server' && catalog.mcp.disabledServerIds.length > 0) ||
    new Set(catalog.mcp.disabledServerIds).size !== catalog.mcp.disabledServerIds.length
  ) {
    throw new CatalogIntegrityError('Catalog scope or shared selection is invalid.');
  }
}

/** Validates Skill import preconditions without touching snapshot files or catalog storage. */
export function inspectWorkspaceSkillImport(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly baseDigest?: string | null;
  readonly dataRoot: string;
  readonly displayName: string;
  readonly expectedRevision: number;
  readonly id?: string;
  readonly tree: readonly CatalogTreeFile[];
  readonly workspaceId: string;
}): {
  readonly current: ResourceCatalogDocument;
  readonly digest: string;
  readonly entries: readonly OpenKitTreeEntry[];
  readonly id: string;
} {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  SkillEntryRecordSchema.shape.displayName.parse(input.displayName);
  const { entries, digest } = validateCatalogTree(input.tree);
  validateSkillTree(entries);
  const id = ResourceCatalogIdSchema.parse(input.id ?? skillIdFromDisplayName(input.displayName));
  const existing = current.skills.entries.find((entry) => entry.id === id);
  if (existing?.availability === 'removed') throw new CatalogNotFoundError(`Skill removed: ${id}`);
  if (
    input.baseDigest &&
    !current.skills.versions.some((item) => item.entryId === id && item.digest === input.baseDigest)
  ) {
    throw new CatalogNotFoundError(`Skill base version not found: ${input.baseDigest}`);
  }
  const retainedVersion = current.skills.versions.find(
    (item) => item.entryId === id && item.digest === digest
  );
  if (retainedVersion) {
    const existingPath = resolveDataRootPath(
      input.dataRoot,
      'workspaces',
      input.workspaceId,
      'catalog',
      'skill-snapshots',
      id,
      digest.slice('sha256:'.length)
    );
    if (existsSync(existingPath)) {
      verifySkillSnapshot(input, { ...retainedVersion, contentState: 'retained' });
    }
  }
  return { current, digest, entries, id };
}

/**
 * Imports one Skill directory as an inactive-or-current version depending on create semantics.
 * Reuses immutable metadata for identical bytes; provenance describes only the first admission.
 *
 * @param input Workspace, identity, and tree.
 * @returns Updated catalog and version.
 */
export function importWorkspaceSkill(input: {
  readonly activate: boolean;
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly baseDigest?: string | null;
  readonly createdAt: string;
  readonly dataRoot: string;
  readonly displayName: string;
  readonly expectedRevision: number;
  readonly id?: string;
  readonly persist?: boolean;
  readonly pluginMemberKey?: string | null;
  readonly pluginVersionDigest?: string | null;
  readonly producer: CatalogProducer;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly sourceCommit?: string | null;
  readonly sourceLocator?: string;
  readonly sourceSubpath?: string | null;
  readonly uploadedSourceId?: string | null;
  readonly tree: readonly CatalogTreeFile[];
  readonly workspaceId: string;
}): { catalog: ResourceCatalogDocument; version: SkillVersionRecord } {
  const { current, entries, digest, id } = inspectWorkspaceSkillImport(input);
  const existing = current.skills.entries.find((entry) => entry.id === id);
  const layout = ensureWorkspaceLayout(input.dataRoot, input.workspaceId);
  const retainedVersion = current.skills.versions.find(
    (item) => item.entryId === id && item.digest === digest
  );
  const version: SkillVersionRecord = retainedVersion
    ? { ...retainedVersion, contentState: 'retained' }
    : {
        contentState: 'retained',
        createdAt: input.createdAt,
        digest,
        digestFormat: 'openkit-tree-v1',
        entryId: id,
        inventory: inventoryFromEntries(entries),
        producer: input.producer,
        provenance: {
          baseDigest: input.baseDigest ?? null,
          pluginMemberKey: input.pluginMemberKey ?? null,
          pluginVersionDigest: input.pluginVersionDigest ?? null,
          sourceCommit: input.sourceCommit ?? null,
          ...(input.sourceLocator === undefined ? {} : { sourceLocator: input.sourceLocator }),
          sourceSubpath: input.sourceSubpath ?? null,
          uploadedSourceId: input.uploadedSourceId ?? null,
        },
        publisherVersion: null,
      };
  if (!retainedVersion) SkillVersionRecordSchema.parse(version);
  const snapshotPath = join(layout.catalogSkillSnapshots, id, digest.slice('sha256:'.length));
  if (existsSync(snapshotPath)) verifySkillSnapshot(input, version);
  materializeSnapshot(snapshotPath, entries);
  const nextEntries = existing
    ? current.skills.entries.map((entry) =>
        entry.id === id
          ? {
              ...entry,
              currentDigest: input.activate ? digest : entry.currentDigest,
              displayName: input.displayName,
            }
          : entry
      )
    : [
        ...current.skills.entries,
        {
          availability: 'available' as const,
          currentDigest: input.activate ? digest : null,
          description: null,
          displayName: input.displayName,
          id,
        },
      ];
  const versions = retainedVersion
    ? current.skills.versions.map((item) => (item === retainedVersion ? version : item))
    : [...current.skills.versions, version];
  const nextCatalog = parseResourceCatalogDocument({
    ...current,
    skills: { ...current.skills, entries: nextEntries, versions },
  });
  if (input.persist === false) {
    return { catalog: nextCatalog, version };
  }
  const catalog = publishWorkspaceResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'skill', targetId: id }],
          },
        }
      : {}),
    workspaceId: input.workspaceId,
  });
  // Public results use the known-field projection; retained annotations stay in catalog storage.
  return {
    catalog,
    version: catalog.skills.versions.find((item) => item.entryId === id && item.digest === digest)!,
  };
}

/** Validates Skill candidate submission preconditions without writing snapshots or catalog metadata. */
export function inspectWorkspaceSkillCandidateSubmit(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly baseDigest: string | null;
  readonly dataRoot: string;
  readonly entryId: string;
  readonly evidenceRefs?: readonly string[];
  readonly expectedRevision: number;
  readonly producer: CatalogProducer;
  readonly summary: string;
  readonly submitter?: CatalogProducer;
  readonly tree: readonly CatalogTreeFile[];
  readonly workspaceId: string;
}): { readonly candidateDigest: string; readonly current: ResourceCatalogDocument } {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  SkillCandidateRecordSchema.shape.summary.parse(input.summary);
  SkillCandidateRecordSchema.shape.evidenceRefs.parse(input.evidenceRefs ?? []);
  SkillCandidateRecordSchema.shape.submitter.parse(input.submitter ?? input.producer);
  const entry = current.skills.entries.find((item) => item.id === input.entryId);
  if (entry?.availability === 'removed' || (!entry && input.baseDigest !== null)) {
    throw new CatalogNotFoundError(`Skill not found: ${input.entryId}`);
  }
  if (entry && input.baseDigest === null)
    throw new CatalogInputError('An existing Skill requires an exact candidate base digest.');
  const checked = inspectWorkspaceSkillImport({
    baseCatalog: current,
    baseDigest: input.baseDigest,
    dataRoot: input.dataRoot,
    displayName: entry?.displayName ?? input.entryId,
    expectedRevision: input.expectedRevision,
    id: input.entryId,
    tree: input.tree,
    workspaceId: input.workspaceId,
  });
  return { candidateDigest: checked.digest, current };
}

/** Submits a Skill candidate without changing the current pointer. */
export function submitWorkspaceSkillCandidate(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly baseDigest: string | null;
  readonly candidateId?: string | undefined;
  readonly createdAt: string;
  readonly dataRoot: string;
  readonly entryId: string;
  readonly evidenceRefs?: readonly string[];
  readonly expectedRevision: number;
  readonly persist?: boolean;
  readonly producer: CatalogProducer;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly summary: string;
  readonly submitter?: CatalogProducer;
  readonly tree: readonly CatalogTreeFile[];
  readonly uploadedSourceId?: string | null;
  readonly workspaceId: string;
}): { candidate: SkillCandidateRecord; catalog: ResourceCatalogDocument } {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  SkillCandidateRecordSchema.shape.summary.parse(input.summary);
  const evidenceRefs = SkillCandidateRecordSchema.shape.evidenceRefs.parse(
    input.evidenceRefs ?? []
  );
  const submitter = SkillCandidateRecordSchema.shape.submitter.parse(
    input.submitter ?? input.producer
  );
  const entry = current.skills.entries.find((item) => item.id === input.entryId);
  if (entry?.availability === 'removed' || (!entry && input.baseDigest !== null)) {
    throw new CatalogNotFoundError(`Skill not found: ${input.entryId}`);
  }
  if (entry && input.baseDigest === null)
    throw new CatalogInputError('An existing Skill requires an exact candidate base digest.');
  const candidateId = input.candidateId ?? allocateEntityId('cand');
  const imported = importWorkspaceSkill({
    activate: false,
    baseCatalog: current,
    baseDigest: input.baseDigest,
    createdAt: input.createdAt,
    dataRoot: input.dataRoot,
    displayName: entry?.displayName ?? input.entryId,
    expectedRevision: input.expectedRevision,
    id: input.entryId,
    persist: false,
    producer: input.producer,
    tree: input.tree,
    uploadedSourceId: input.uploadedSourceId ?? null,
    workspaceId: input.workspaceId,
  });
  const candidate: SkillCandidateRecord = {
    baseDigest: input.baseDigest,
    candidateDigest: imported.version.digest,
    createdAt: input.createdAt,
    decision: null,
    disposition: 'proposed',
    entryId: input.entryId,
    evidenceRefs,
    id: candidateId,
    producer: input.producer,
    summary: input.summary,
    submitter,
  };
  const nextCatalog: ResourceCatalogDocument = {
    ...imported.catalog,
    skills: {
      ...imported.catalog.skills,
      candidates: [...imported.catalog.skills.candidates, candidate],
    },
  };
  if (input.persist === false) {
    return { candidate, catalog: nextCatalog };
  }
  const catalog = publishWorkspaceResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [
              { targetKind: 'skill-candidate', targetId: candidate.id },
              { targetKind: 'skill', targetId: input.entryId },
            ],
          },
        }
      : {}),
    workspaceId: input.workspaceId,
  });
  return { candidate, catalog };
}

/** Validates Skill candidate decision preconditions without publishing the catalog. */
export function inspectWorkspaceSkillCandidateDecision(input: {
  readonly actor: CatalogProducer;
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly candidateId: string;
  readonly configurationOwner?: boolean;
  readonly dataRoot: string;
  readonly decision: 'promoted' | 'rejected' | 'withdrawn';
  readonly expectedCurrentDigest?: string | null;
  readonly expectedRevision: number;
  readonly missingAsIntegrity?: boolean;
  readonly workspaceId: string;
}): { readonly candidate: SkillCandidateRecord; readonly current: ResourceCatalogDocument } {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  const candidate = current.skills.candidates.find((item) => item.id === input.candidateId);
  if (!candidate || candidate.disposition !== 'proposed') {
    throw new CatalogNotFoundError(`Skill candidate not found: ${input.candidateId}`);
  }
  if (
    input.decision === 'withdrawn' &&
    !input.configurationOwner &&
    (candidate.submitter?.id !== input.actor.id || candidate.submitter?.kind !== input.actor.kind)
  ) {
    throw new CatalogForbiddenError(
      'Only the submitting actor or configuration owner can withdraw a Skill candidate.'
    );
  }
  const entry = current.skills.entries.find((item) => item.id === candidate.entryId);
  if (
    Object.hasOwn(input, 'expectedCurrentDigest') &&
    entry?.currentDigest !== input.expectedCurrentDigest
  )
    throw new CatalogConflictError('Skill current digest conflict.');
  if (
    input.decision === 'promoted' &&
    candidate.baseDigest !==
      current.skills.entries.find((item) => item.id === candidate.entryId)?.currentDigest
  ) {
    throw new CatalogConflictError('Skill candidate base no longer matches the current digest.');
  }
  if (input.decision === 'promoted') {
    if (entry?.availability !== 'available')
      throw new CatalogNotFoundError(`Skill not found: ${candidate.entryId}`);
    const version = current.skills.versions.find(
      (item) => item.entryId === candidate.entryId && item.digest === candidate.candidateDigest
    );
    if (!version)
      throw new CatalogNotFoundError(`Skill version not found: ${candidate.candidateDigest}`);
    verifySkillSnapshot(input, version, input.missingAsIntegrity);
  }
  return { candidate, current };
}

/** Promotes, rejects, or withdraws one proposed candidate. */
export function decideWorkspaceSkillCandidate(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly candidateId: string;
  readonly dataRoot: string;
  readonly decision: 'promoted' | 'rejected' | 'withdrawn';
  readonly decisionContext: SkillCandidateDecisionContext;
  readonly configurationOwner?: boolean;
  readonly expectedCurrentDigest?: string | null;
  readonly expectedRevision: number;
  readonly missingAsIntegrity?: boolean;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  if (!input.decisionContext)
    throw new CatalogIntegrityError(
      'Skill candidate decisions require exact actor and Audit lineage.'
    );
  const { candidate, current } = inspectWorkspaceSkillCandidateDecision({
    actor: input.decisionContext.actor,
    ...(input.baseCatalog === undefined ? {} : { baseCatalog: input.baseCatalog }),
    candidateId: input.candidateId,
    ...(input.configurationOwner === undefined
      ? {}
      : { configurationOwner: input.configurationOwner }),
    dataRoot: input.dataRoot,
    decision: input.decision,
    ...(Object.hasOwn(input, 'expectedCurrentDigest')
      ? { expectedCurrentDigest: input.expectedCurrentDigest }
      : {}),
    expectedRevision: input.expectedRevision,
    ...(input.missingAsIntegrity === undefined
      ? {}
      : { missingAsIntegrity: input.missingAsIntegrity }),
    workspaceId: input.workspaceId,
  });
  const decisionTargets: CatalogTargetRef[] =
    input.decision === 'promoted'
      ? [
          { targetKind: 'skill-candidate', targetId: candidate.id },
          { targetKind: 'skill', targetId: candidate.entryId },
        ]
      : [{ targetKind: 'skill-candidate', targetId: candidate.id }];
  const nextCatalog: ResourceCatalogDocument = {
    ...current,
    skills: {
      ...current.skills,
      candidates: current.skills.candidates.map((item) =>
        item.id === candidate.id
          ? { ...item, decision: input.decisionContext, disposition: input.decision }
          : item
      ),
      entries:
        input.decision === 'promoted'
          ? current.skills.entries.map((entry) =>
              entry.id === candidate.entryId
                ? { ...entry, currentDigest: candidate.candidateDigest }
                : entry
            )
          : current.skills.entries,
    },
  };
  if (input.persist === false) {
    return nextCatalog;
  }
  return publishWorkspaceResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: decisionTargets,
          },
        }
      : {}),
    workspaceId: input.workspaceId,
  });
}

/** Validates Skill pin preconditions without publishing the catalog. */
export function inspectWorkspaceSkillPin(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string | null;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly expectedPinDigest?: string | null;
  readonly missingAsIntegrity?: boolean;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  const entry = current.skills.entries.find((item) => item.id === input.entryId);
  if (!entry) throw new CatalogNotFoundError(`Skill not found: ${input.entryId}`);
  const prior = current.skills.pins.find((pin) => pin.entryId === input.entryId)?.digest ?? null;
  if (Object.hasOwn(input, 'expectedPinDigest') && prior !== input.expectedPinDigest)
    throw new CatalogConflictError('Skill pin digest conflict.');
  if (input.digest !== null) {
    const version = current.skills.versions.find(
      (item) => item.entryId === input.entryId && item.digest === input.digest
    );
    if (entry.availability !== 'available' || !version)
      throw new CatalogNotFoundError(`Skill version not found: ${input.entryId}/${input.digest}`);
    verifySkillSnapshot(input, version, input.missingAsIntegrity);
  }
  return current;
}

/** Sets or clears one Workspace Skill pin. */
export function setWorkspaceSkillPin(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string | null;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly expectedPinDigest?: string | null;
  readonly missingAsIntegrity?: boolean;
  readonly persist?: boolean;
  /** Winning command admission; omitted attribution stays unknown. */
  readonly pinAuditRef?: string;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current = inspectWorkspaceSkillPin(input);
  // A new publication cannot inherit a prior command's attribution, including an identical pin.
  const { pinAuditRef: _priorAudit, ...retainedPin } =
    current.skills.pins.find((pin) => pin.entryId === input.entryId) ?? {};
  const pins =
    input.digest === null
      ? current.skills.pins.filter((pin) => pin.entryId !== input.entryId)
      : [
          ...current.skills.pins.filter((pin) => pin.entryId !== input.entryId),
          {
            ...retainedPin,
            digest: input.digest,
            entryId: input.entryId,
            ...(input.pinAuditRef === undefined ? {} : { pinAuditRef: input.pinAuditRef }),
          },
        ];
  const nextCatalog: ResourceCatalogDocument = { ...current, skills: { ...current.skills, pins } };
  if (input.persist === false) {
    return nextCatalog;
  }
  const admissionId = input.publicationAuditAdmissionId ?? input.pinAuditRef;
  return publishWorkspaceResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    ...(admissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: admissionId,
            targets: [{ targetKind: 'skill', targetId: input.entryId }],
          },
        }
      : {}),
    workspaceId: input.workspaceId,
  });
}

/** Validates Skill default selection preconditions without publishing the catalog. */
export function inspectWorkspaceSkillDefault(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly expectedCurrentDigest?: string | null;
  readonly missingAsIntegrity?: boolean;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  const entry = current.skills.entries.find((item) => item.id === input.entryId);
  if (
    Object.hasOwn(input, 'expectedCurrentDigest') &&
    entry?.currentDigest !== input.expectedCurrentDigest
  )
    throw new CatalogConflictError('Skill current digest conflict.');
  const version = current.skills.versions.find(
    (item) => item.entryId === input.entryId && item.digest === input.digest
  );
  if (entry?.availability !== 'available' || !version) {
    throw new CatalogNotFoundError(`Skill version not found: ${input.digest}`);
  }
  verifySkillSnapshot(input, version, input.missingAsIntegrity);
  return current;
}

/** Selects the current Skill default digest. */
export function selectWorkspaceSkillDefault(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly expectedCurrentDigest?: string | null;
  readonly missingAsIntegrity?: boolean;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current = inspectWorkspaceSkillDefault(input);
  const nextCatalog: ResourceCatalogDocument = {
    ...current,
    skills: {
      ...current.skills,
      entries: current.skills.entries.map((entry) =>
        entry.id === input.entryId ? { ...entry, currentDigest: input.digest } : entry
      ),
    },
  };
  if (input.persist === false) {
    return nextCatalog;
  }
  return publishWorkspaceResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'skill', targetId: input.entryId }],
          },
        }
      : {}),
    workspaceId: input.workspaceId,
  });
}

/** Reads and verifies the exact retained Skill tree without source lookup or selection changes. */
export function readWorkspaceSkillSnapshot(input: {
  readonly catalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly missingAsIntegrity?: boolean;
  readonly workspaceId: string;
}) {
  const catalog = input.catalog ?? loadWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  const version = catalog.skills.versions.find(
    (item) => item.entryId === input.entryId && item.digest === input.digest
  );
  if (!version)
    throw new CatalogNotFoundError(`Skill version not found: ${input.entryId}/${input.digest}`);
  return { entries: verifySkillSnapshot(input, version, input.missingAsIntegrity), version };
}

/** Rejects missing, unsafe or changed retained content before selection or disclosure. */
function verifySkillSnapshot(
  { dataRoot, workspaceId }: { readonly dataRoot: string; readonly workspaceId: string },
  version: SkillVersionRecord,
  missingAsIntegrity?: boolean
): readonly OpenKitTreeEntry[] {
  return verifySkillSnapshotAt(
    dirname(catalogDocumentPath(dataRoot, workspaceId)),
    version,
    missingAsIntegrity
  );
}

/** Proves that a catalog directory holds one Skill version exactly as its record describes it. */
export function verifySkillSnapshotAt(
  catalogRoot: string,
  version: SkillVersionRecord,
  missingAsIntegrity?: boolean
): readonly OpenKitTreeEntry[] {
  if (version.contentState === 'purged')
    throw new CatalogContentUnavailableError(
      `Skill content was purged: ${version.entryId}/${version.digest}`
    );
  const path = join(
    catalogRoot,
    'skill-snapshots',
    version.entryId,
    version.digest.slice('sha256:'.length)
  );
  if (!existsSync(path)) {
    if (missingAsIntegrity) {
      throw new CatalogIntegrityError(
        `Retained Skill content is missing on disk: ${version.entryId}/${version.digest}`
      );
    }
    throw new CatalogContentUnavailableError(
      `Skill content unavailable: ${version.entryId}/${version.digest}`
    );
  }
  try {
    assertCanonicalDirectory(dirname(path));
    const tree = digestOpenKitTree(path);
    if (tree.digest !== version.digest) throw new Error('Digest mismatch.');
    const inventory = inventoryFromEntries(tree.entries);
    if (
      inventory.length !== version.inventory.length ||
      inventory.some(
        (row) =>
          !version.inventory.some(
            (retained) =>
              row.path === retained.path &&
              row.kind === retained.kind &&
              row.sha256 === retained.sha256 &&
              row.size === retained.size &&
              row.executable === retained.executable
          )
      )
    )
      throw new Error('Inventory mismatch.');
    return tree.entries;
  } catch (cause) {
    throw new CatalogIntegrityError(
      `Skill snapshot integrity failed: ${version.entryId}/${version.digest}`,
      { cause }
    );
  }
}

/** Validates Skill removal preconditions without publishing the catalog. */
export function inspectWorkspaceSkillRemove(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  if (!current.skills.entries.some((entry) => entry.id === input.entryId))
    throw new CatalogNotFoundError(`Skill not found: ${input.entryId}`);
  return current;
}

/** Blocks future selection while retaining exact history, pins and snapshot bytes. */
export function removeWorkspaceSkill(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current = inspectWorkspaceSkillRemove(input);
  const nextCatalog: ResourceCatalogDocument = {
    ...current,
    skills: {
      ...current.skills,
      entries: current.skills.entries.map((entry) =>
        entry.id === input.entryId
          ? { ...entry, availability: 'removed', currentDigest: null }
          : entry
      ),
    },
  };
  if (input.persist === false) {
    return nextCatalog;
  }
  return publishWorkspaceResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'skill', targetId: input.entryId }],
          },
        }
      : {}),
    workspaceId: input.workspaceId,
  });
}

/** Inspects catalog and external retention references before purging one Skill version. */
export function inspectWorkspaceSkillPurge(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly retainedReferences: readonly string[] | null | (() => readonly string[] | null);
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  if (
    !current.skills.versions.some(
      (version) => version.entryId === input.entryId && version.digest === input.digest
    )
  )
    throw new CatalogNotFoundError(`Skill version not found: ${input.entryId}/${input.digest}`);
  const retainedReferences =
    typeof input.retainedReferences === 'function'
      ? input.retainedReferences()
      : input.retainedReferences;
  const references = [...(retainedReferences ?? ['retention_authority_unavailable'])];
  if (
    current.skills.entries.some(
      (entry) => entry.id === input.entryId && entry.currentDigest === input.digest
    )
  )
    references.push(`skill_default:${input.entryId}`);
  if (
    current.skills.pins.some((pin) => pin.entryId === input.entryId && pin.digest === input.digest)
  )
    references.push(`skill_pin:${input.entryId}`);
  for (const candidate of current.skills.candidates) {
    if (
      candidate.entryId === input.entryId &&
      candidate.disposition === 'proposed' &&
      (candidate.baseDigest === input.digest || candidate.candidateDigest === input.digest)
    )
      references.push(`skill_candidate:${candidate.id}`);
  }
  for (const version of current.plugins.versions) {
    if (
      version.members.some(
        (member) =>
          member.kind === 'skill' &&
          member.catalogId === input.entryId &&
          member.versionDigest === input.digest
      )
    )
      references.push(`plugin_version:${version.entryId}/${version.digest}`);
  }
  if (references.length > 0) throw new CatalogRetentionError(references);
  return current;
}

function finalizeWorkspaceSkillPurgeSync(
  input: {
    readonly dataRoot: string;
    readonly digest: string;
    readonly entryId: string;
    readonly expectedRevision: number;
    readonly persist?: boolean;
    readonly publicationAuditAdmissionId?: string | undefined;
    readonly workspaceId: string;
  },
  current: ResourceCatalogDocument
): ResourceCatalogDocument {
  const path = skillSnapshotPath(input.dataRoot, input.workspaceId, input.entryId, input.digest);
  try {
    removeCanonicalTreeSync(path);
    const nextCatalog: ResourceCatalogDocument = {
      ...current,
      skills: {
        ...current.skills,
        versions: current.skills.versions.map((version) =>
          version.entryId === input.entryId && version.digest === input.digest
            ? { ...version, contentState: 'purged' }
            : version
        ),
      },
    };
    if (input.persist === false) {
      return nextCatalog;
    }
    return publishWorkspaceResourceCatalog({
      catalog: nextCatalog,
      dataRoot: input.dataRoot,
      expectedRevision: input.expectedRevision,
      ...(input.publicationAuditAdmissionId
        ? {
            publicationAudit: {
              admissionAuditEventId: input.publicationAuditAdmissionId,
              targets: [{ targetKind: 'skill', targetId: input.entryId }],
            },
          }
        : {}),
      workspaceId: input.workspaceId,
    });
  } catch (cause) {
    // The receipt owner retains admitted intent; a new request must inspect any unacknowledged deletion.
    throw new CatalogIntegrityError(
      'Skill purge could not acknowledge content deletion and catalog publication.',
      { cause }
    );
  }
}

/** Synchronous Skill version purge for registered off-Main storage operations. */
export function purgeWorkspaceSkillVersionSync(input: {
  /** Runs synchronously inside the owning storage transaction after retention checks pass. */
  readonly onAdmitted?: (current: ResourceCatalogDocument) => void;
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly retainedReferences: readonly string[] | null | (() => readonly string[] | null);
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current = inspectWorkspaceSkillPurge(input);
  input.onAdmitted?.(current);
  return finalizeWorkspaceSkillPurgeSync(input, current);
}

/** Purges only after complete reference admission by the existing external retention owners. */
export async function purgeWorkspaceSkillVersion(input: {
  /** Persists required native deletion admission after reference checks and before any deletion. */
  readonly admitDeletion?: () => void | Promise<void>;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly retainedReferences: readonly string[] | null | (() => readonly string[] | null);
  readonly workspaceId: string;
}): Promise<ResourceCatalogDocument> {
  // The original deletion admission now waits for FULL; repeat current catalog and retention proofs after that wait.
  let current = inspectWorkspaceSkillPurge(input);
  if (input.admitDeletion) {
    await input.admitDeletion();
    current = inspectWorkspaceSkillPurge(input);
  }
  return finalizeWorkspaceSkillPurgeSync(input, current);
}

/** Validates MCP create or stage-version preconditions without writing directories or catalog files. */
export function inspectMcpConfigCreate(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly declaration: unknown;
  readonly displayName: string;
  readonly expectedRevision: number;
  readonly id?: string;
  readonly owner: ResourceCatalogOwner;
  readonly requireExistingEntry?: boolean;
  readonly selectCurrent?: boolean;
}): { readonly current: ResourceCatalogDocument; readonly digest: string; readonly id: string } {
  const declaration = McpHttpDeclarationSchema.parse(input.declaration);
  const digest = digestMcpConfig(declaration, null);
  const id = input.id ?? skillIdFromDisplayName(input.displayName);
  if (id === 'openkit-generative') {
    throw new CatalogForbiddenError('Catalog id is reserved for a built-in Worker MCP surface.');
  }
  const current = input.baseCatalog ?? readResourceCatalog(input.dataRoot, input.owner);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  const entry = current.mcp.entries.find((item) => item.id === id);
  if (input.requireExistingEntry && !entry) {
    throw new CatalogNotFoundError('MCP entry not found.');
  }
  if (entry?.availability === 'removed') throw new CatalogNotFoundError('MCP entry was removed.');
  return { current, digest, id };
}

/** Creates an inactive MCP configuration version and optional binding. */
export function createMcpConfig(input: {
  readonly allowedTools?: readonly string[];
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly createdAt: string;
  readonly dataRoot: string;
  readonly declaration: unknown;
  readonly displayName: string;
  readonly expectedRevision: number;
  readonly id?: string;
  readonly packageRootDigest?: string | null;
  readonly persist?: boolean;
  readonly pluginMemberKey?: string | null;
  readonly pluginVersionDigest?: string | null;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly selectCurrent?: boolean;
  readonly owner: ResourceCatalogOwner;
}): { catalog: ResourceCatalogDocument; version: McpConfigVersionRecord } {
  const declaration = McpHttpDeclarationSchema.parse(input.declaration);
  const packageRootDigest = input.packageRootDigest ?? null;
  const digest = digestMcpConfig(declaration, packageRootDigest);
  const id = input.id ?? skillIdFromDisplayName(input.displayName);
  if (id === 'openkit-generative') {
    throw new CatalogForbiddenError('Catalog id is reserved for a built-in Worker MCP surface.');
  }
  const current = input.baseCatalog ?? readResourceCatalog(input.dataRoot, input.owner);
  const existingBinding = current.mcp.bindings.find((item) => item.entryId === id);
  const entry = current.mcp.entries.find((item) => item.id === id);
  if (entry?.availability === 'removed') throw new CatalogNotFoundError('MCP entry was removed.');
  const version: McpConfigVersionRecord = {
    createdAt: input.createdAt,
    declaration,
    digest,
    digestFormat: 'openkit-mcp-config-v1',
    entryId: id,
    packageRootDigest,
    pluginVersionDigest: input.pluginVersionDigest ?? null,
    provenance: {
      pluginMemberKey: input.pluginMemberKey ?? null,
      sourceCommit: null,
      uploadedSourceId: null,
    },
    publisherLabel: null,
  };
  const currentVersionDigest = input.selectCurrent ? digest : (entry?.currentVersionDigest ?? null);
  const entries = entry
    ? current.mcp.entries.map((item) =>
        item.id === id ? { ...item, currentVersionDigest, displayName: input.displayName } : item
      )
    : [
        ...current.mcp.entries,
        {
          availability: 'available' as const,
          currentVersionDigest,
          displayName: input.displayName,
          id,
        },
      ];
  const versions = current.mcp.versions.some(
    (item) => item.entryId === id && item.digest === digest
  )
    ? current.mcp.versions
    : [...current.mcp.versions, version];
  const allowedTools = [...(input.allowedTools ?? [])];
  const bindings = [...current.mcp.bindings];
  if (!existingBinding && allowedTools.length > 0) {
    const packageDataKey = mcpDataKey(current, input.owner, id);
    prepareMcpData(input.dataRoot, input.owner, packageDataKey);
    bindings.push({
      allowedTools,
      credentialBindings: [],
      enabled: false,
      entryId: id,
      packageDataKey,
      pinnedSchemaSnapshotId: null,
      revision: 1,
      schemaPolicy: 'tracking',
      timeoutMs: 60_000,
    });
  }
  const nextCatalog = parseResourceCatalogDocument({
    ...current,
    mcp: { ...current.mcp, bindings, entries, versions },
  });
  if (input.persist === false) {
    return { catalog: nextCatalog, version };
  }
  const catalog = publishResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    owner: input.owner,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'mcp', targetId: id }],
          },
        }
      : {}),
  });
  return { catalog, version };
}

/** Projects a binding's open person Actions into the redacted update response summary. */
export function projectMcpPersonActionsSummary(
  personActions: McpPersonActionsReader | undefined,
  preserved: boolean
): McpBindingMutationResponse['personActions'] {
  if (!personActions) return undefined;
  return {
    preserved,
    tools: personActions.tools
      .filter((tool): tool is typeof tool & { readonly effect: McpPersonActionEffect } =>
        isKnownMcpPersonActionEffect(tool.effect)
      )
      .map(({ name, effect }) => ({ name, effect })),
    credentialSlots: personActions.credentialBindings.map(({ slot }) => slot),
  };
}

/** Validates write-time personActions invariants against allowedTools, credential slots, HTTP endpoint, and JSON Schema. */
function validateMcpPersonActionsWrite(
  binding: McpBindingRecord,
  version: McpConfigVersionRecord | undefined
): void {
  const personActions = binding.personActions;
  if (!personActions) return;
  if (!version || version.declaration.kind !== 'http') {
    throw new CatalogInputError('Person Actions require an active HTTP MCP server declaration.');
  }
  const allowed = new Set(binding.allowedTools);
  const ajv = new Ajv2020({ allErrors: false, strict: false });
  for (const tool of personActions.tools) {
    if (!isKnownMcpPersonActionEffect(tool.effect)) continue;
    if (!allowed.has(tool.name)) {
      throw new CatalogInputError(
        `Person Action tool ${tool.name} must also be listed in allowedTools.`
      );
    }
    if (mcpCatalogContainsRawSecret(tool)) {
      throw new CatalogInputError('Person Action definitions must not contain raw secrets.');
    }
    try {
      const { $schema: _dialect, ...rules } = tool.definition.inputSchema;
      ajv.compile(rules);
    } catch (cause) {
      throw new CatalogInputError(`Person Action tool ${tool.name} has an invalid inputSchema.`, {
        cause,
      });
    }
  }
  if (personActions.credentialBindings.length > 0) {
    const endpoint = new URL(version.declaration.endpoint);
    if (
      endpoint.protocol === 'http:' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
    ) {
      throw new CatalogInputError('Credential-bearing remote MCP endpoints must use HTTPS.');
    }
  }
  if (binding.credentialBindings.length > 0) {
    const workerSlots = binding.credentialBindings
      .map(({ slot }) => slot)
      .toSorted(compareCodeUnits);
    const personSlots = personActions.credentialBindings
      .map(({ slot }) => slot)
      .toSorted(compareCodeUnits);
    if (
      workerSlots.length !== personSlots.length ||
      workerSlots.some((slot, index) => slot !== personSlots[index])
    ) {
      throw new CatalogInputError(
        'Person Action credentialBindings must match every credential slot of this MCP server.'
      );
    }
  }
}

/** Validates MCP binding update preconditions without creating data directories or publishing. */
export function inspectMcpBindingUpdate(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly binding: Omit<McpBindingRecord, 'entryId' | 'packageDataKey' | 'personActions'> & {
    readonly packageDataKey?: string;
    readonly personActions?: McpBindingRecord['personActions'] | null | undefined;
  };
  readonly dataRoot: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly owner: ResourceCatalogOwner;
}): {
  readonly current: ResourceCatalogDocument;
  readonly existing: McpBindingRecord | undefined;
  readonly nextBinding: McpBindingRecord;
  readonly packageDataKey: string;
  readonly downgradedWriteTools: readonly string[];
} {
  const current = input.baseCatalog ?? readResourceCatalog(input.dataRoot, input.owner);
  const existing = current.mcp.bindings.find((item) => item.entryId === input.entryId);
  if (current.revision !== input.expectedRevision) {
    throw new CatalogConflictError();
  }
  if (current.mcp.entries.find((entry) => entry.id === input.entryId)?.availability === 'removed') {
    throw new CatalogNotFoundError('MCP entry was removed.');
  }
  if ((existing?.revision ?? 0) !== input.binding.revision) {
    throw new CatalogConflictError('MCP binding revision conflict.');
  }
  const packageDataKey =
    existing?.packageDataKey ?? mcpDataKey(current, input.owner, input.entryId);
  const { personActions: requestedPersonActions, ...bindingRest } = input.binding;
  const resolvedPersonActions =
    requestedPersonActions === null
      ? undefined
      : requestedPersonActions === undefined
        ? existing?.personActions
        : requestedPersonActions;
  const nextBinding: McpBindingRecord = {
    ...existing,
    ...bindingRest,
    entryId: input.entryId,
    packageDataKey,
    revision: (existing?.revision ?? 0) + 1,
    ...(resolvedPersonActions === undefined ? {} : { personActions: resolvedPersonActions }),
  };
  if (resolvedPersonActions === undefined) {
    delete nextBinding.personActions;
  }
  const currentDigest = current.mcp.entries.find(
    (entry) => entry.id === input.entryId
  )?.currentVersionDigest;
  const version = current.mcp.versions.find(
    (candidate) => candidate.entryId === input.entryId && candidate.digest === currentDigest
  );
  if (version) {
    const parsed = WorkspaceMcpServerSchema.safeParse(effectiveMcpServer(nextBinding, version));
    if (!parsed.success) {
      throw new McpBindingValidationError(parsed.error);
    }
  }
  validateMcpPersonActionsWrite(nextBinding, version);
  const previousEffects = new Map(
    (existing?.personActions?.tools ?? []).map((tool) => [tool.name, tool.effect])
  );
  const downgradedWriteTools = (nextBinding.personActions?.tools ?? [])
    .filter((tool) => previousEffects.get(tool.name) === 'write' && tool.effect === 'read')
    .map((tool) => tool.name);
  return { current, existing, nextBinding, packageDataKey, downgradedWriteTools };
}

/** Validates one MCP binding against its current transport before compare-and-set publication. */
export function updateMcpBinding(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly binding: Omit<McpBindingRecord, 'entryId' | 'packageDataKey' | 'personActions'> & {
    readonly packageDataKey?: string;
    readonly personActions?: McpBindingRecord['personActions'] | null | undefined;
  };
  readonly dataRoot: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly owner: ResourceCatalogOwner;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
}): ResourceCatalogDocument {
  const { current, nextBinding, packageDataKey } = inspectMcpBindingUpdate(input);
  prepareMcpData(input.dataRoot, input.owner, packageDataKey);
  const nextCatalog: ResourceCatalogDocument = {
    ...current,
    mcp: {
      ...current.mcp,
      bindings: [
        ...current.mcp.bindings.filter((item) => item.entryId !== input.entryId),
        nextBinding,
      ],
    },
  };
  if (input.persist === false) {
    return nextCatalog;
  }
  return publishResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    owner: input.owner,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'mcp', targetId: input.entryId }],
          },
        }
      : {}),
  });
}

/** Validates MCP version selection preconditions without publishing the catalog. */
export function inspectMcpVersionSelect(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly expectedCurrentDigest?: string | null;
  readonly owner: ResourceCatalogOwner;
}): ResourceCatalogDocument {
  const current = input.baseCatalog ?? readResourceCatalog(input.dataRoot, input.owner);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  const entry = current.mcp.entries.find((item) => item.id === input.entryId);
  if (entry?.availability !== 'available') throw new CatalogNotFoundError('MCP entry not found.');
  if (
    Object.hasOwn(input, 'expectedCurrentDigest') &&
    entry.currentVersionDigest !== input.expectedCurrentDigest
  )
    throw new CatalogConflictError('MCP current digest conflict.');
  const version = current.mcp.versions.find(
    (item) => item.entryId === input.entryId && item.digest === input.digest
  );
  if (!version) {
    throw new CatalogNotFoundError(`MCP configuration version not found: ${input.digest}`);
  }
  return current;
}

export function requireMcpRestrictions(
  dataRoot: string,
  owner: ResourceCatalogOwner,
  entryId: string,
  previous: McpBindingRecord | undefined,
  next: McpBindingRecord | undefined,
  restrictions: readonly SupplyPolicyRestrictionFact[],
  workspaceCatalogReader?: (workspaceId: string) => ResourceCatalogDocument
) {
  if (!next?.enabled) return;
  const visible = new Map<string, boolean>();
  const applicable = restrictions.filter((rule) => {
    if (owner.kind === 'workspace') return rule.workspaceId === owner.workspaceId;
    if (!visible.has(rule.workspaceId)) {
      const wsCatalog = workspaceCatalogReader
        ? workspaceCatalogReader(rule.workspaceId)
        : loadWorkspaceResourceCatalog(dataRoot, rule.workspaceId);
      visible.set(rule.workspaceId, !hiddenServerMcpIds(wsCatalog).has(entryId));
    }
    return visible.get(rule.workspaceId);
  });
  if (mcpRestrictionHold(owner, entryId, previous, next, applicable).held)
    throw new CatalogForbiddenError('MCP selection would lift an Action restriction.');
}

/** Selects one existing MCP configuration version as current. */
export function selectMcpVersion(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly policyRestrictions?: readonly SupplyPolicyRestrictionFact[];
  readonly workspaceCatalogReader?: (workspaceId: string) => ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly expectedCurrentDigest?: string | null;
  readonly owner: ResourceCatalogOwner;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
}): ResourceCatalogDocument {
  const current = inspectMcpVersionSelect(input);
  const entry = current.mcp.entries.find((item) => item.id === input.entryId);
  const previousVersion = current.mcp.versions.find(
    (item) => item.entryId === input.entryId && item.digest === entry?.currentVersionDigest
  );
  const nextVersion = current.mcp.versions.find(
    (item) => item.entryId === input.entryId && item.digest === input.digest
  );
  const endpointChanged =
    previousVersion?.declaration.kind === 'http' &&
    nextVersion?.declaration.kind === 'http' &&
    previousVersion.declaration.endpoint !== nextVersion.declaration.endpoint;
  // A return to the same digest must not revive approval for an earlier selection.
  const bindings = current.mcp.bindings.map((binding) => {
    if (
      binding.entryId !== input.entryId ||
      !binding.personActions ||
      entry?.currentVersionDigest === input.digest
    )
      return binding;
    const selected = { ...binding, revision: binding.revision + 1 };
    if (endpointChanged) delete selected.personActions;
    return selected;
  });
  if (input.policyRestrictions) {
    const previous = current.mcp.bindings.find((binding) => binding.entryId === input.entryId);
    const next = bindings.find((binding) => binding.entryId === input.entryId);
    requireMcpRestrictions(
      input.dataRoot,
      input.owner,
      input.entryId,
      previous,
      next,
      input.policyRestrictions,
      input.workspaceCatalogReader
    );
  }
  const nextCatalog: ResourceCatalogDocument = {
    ...current,
    mcp: {
      ...current.mcp,
      bindings,
      entries: current.mcp.entries.map((item) =>
        item.id === input.entryId ? { ...item, currentVersionDigest: input.digest } : item
      ),
    },
  };
  if (input.persist === false) {
    return nextCatalog;
  }
  return publishResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    owner: input.owner,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'mcp', targetId: input.entryId }],
          },
        }
      : {}),
  });
}

/** Imports one Agent Plugin package tree and optionally installs selected members. */
export function importWorkspacePlugin(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly createdAt: string;
  readonly dataRoot: string;
  readonly expectedRevision: number;
  readonly install: boolean;
  readonly persist?: boolean;
  readonly producer: CatalogProducer;
  /** Explicit scoped targets preserve original package names without normalization. */
  readonly pluginId?: string;
  readonly memberIds?: Readonly<Record<string, string>>;
  readonly publicationAuditAdmissionId?: string | undefined;
  readonly selectedPackageKeys?: readonly string[];
  readonly treeRoot: string;
  readonly workspaceId: string;
}): {
  catalog: ResourceCatalogDocument;
  diagnostics: Array<{ packageKey: string; reason: string }>;
  touchedTargets: readonly CatalogTargetRef[];
  version: PluginVersionRecord;
} {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) {
    throw new CatalogConflictError();
  }
  const packageTree = digestOpenKitTree(input.treeRoot, {
    maxBytes: 64 * 1024 * 1024,
    maxEntries: 4_096,
  });
  const parsed = parsePluginPackage(packageTree.entries);
  if (input.install && input.selectedPackageKeys) {
    for (const key of input.selectedPackageKeys) {
      const diagnostic = parsed.diagnostics.find(
        (item) => item.packageKey === key || (item.packageKey === 'mcp' && key.startsWith('mcp/'))
      );
      if (diagnostic) throw new CatalogInputError(`${key}: ${diagnostic.reason}`);
      if (![...parsed.skills, ...parsed.mcp].some((item) => item.packageKey === key))
        throw new CatalogInputError(`Unknown Agent Plugin member: ${key}.`);
    }
  }
  const parsedId = ResourceCatalogIdSchema.safeParse(input.pluginId ?? parsed.displayName);
  if (!parsedId.success)
    throw new CatalogInputError('Plugin catalog id requires explicit remapping.');
  const pluginId = parsedId.data;
  const existingPlugin = current.plugins.entries.find((item) => item.id === pluginId);
  if (existingPlugin && !input.pluginId && existingPlugin.displayName !== parsed.displayName)
    throw new CatalogConflictError(
      'Plugin name collides with another source; explicit remapping required.'
    );
  if (existingPlugin?.availability === 'removed') throw new CatalogNotFoundError('Plugin removed.');
  const history = current.plugins.versions.filter((item) => item.entryId === pluginId);
  const mapping = new Map<string, string>();
  for (const version of history) {
    for (const member of version.members) {
      const prior = mapping.get(member.packageKey);
      if (prior && prior !== member.catalogId)
        throw new CatalogConflictError(
          'Plugin member mapping is ambiguous; remapping requires inspection.'
        );
      mapping.set(member.packageKey, member.catalogId);
    }
  }
  const allMembers = [...parsed.skills, ...parsed.mcp];
  if (
    Object.keys(input.memberIds ?? {}).some(
      (key) => !allMembers.some((item) => item.packageKey === key)
    )
  )
    throw new CatalogInputError('Plugin remapping names an unknown member.');
  const assigned = new Set<string>();
  const memberId = (
    member: { packageKey: string; displayName: string },
    kind: 'skill' | 'mcp'
  ): string => {
    const prior = mapping.get(member.packageKey);
    const id = ResourceCatalogIdSchema.safeParse(
      input.memberIds?.[member.packageKey] ?? prior ?? member.displayName
    );
    if (!id.success)
      throw new CatalogInputError('Plugin member catalog id requires explicit remapping.');
    if (prior && prior !== id.data)
      throw new CatalogConflictError('Existing Plugin member mapping cannot be replaced.');
    const entries = kind === 'skill' ? current.skills.entries : current.mcp.entries;
    const existing = entries.find((item) => item.id === id.data);
    if (existing && (!prior || existing.availability === 'removed'))
      throw new CatalogConflictError(
        'Plugin member collides with another source; explicit remapping required.'
      );
    const key = `${kind}:${id.data}`;
    if (assigned.has(key))
      throw new CatalogConflictError(
        'Different Plugin members require distinct catalog ids; explicit remapping required.'
      );
    assigned.add(key);
    return id.data;
  };
  const skills = parsed.skills.map((skill) => ({ ...skill, id: memberId(skill, 'skill') }));
  const mcpMembers = parsed.mcp.map((mcp) => ({ ...mcp, id: memberId(mcp, 'mcp') }));
  const proposedMembers: PluginVersionRecord['members'] = [
    ...skills.map((skill) => ({
      catalogId: skill.id,
      kind: 'skill' as const,
      packageKey: skill.packageKey,
      versionDigest: validateCatalogTree(skill.tree).digest,
    })),
    ...mcpMembers.map((mcp) => ({
      catalogId: mcp.id,
      kind: 'mcp' as const,
      packageKey: mcp.packageKey,
      versionDigest: digestMcpConfig(mcp.declaration, packageTree.digest),
    })),
  ];
  const existingInstallation = current.plugins.installations.find(
    (item) => item.pluginId === pluginId
  );
  if (input.install && existingInstallation) {
    const source = history.find((item) => item.digest === existingInstallation.versionDigest);
    for (const override of existingInstallation.memberOverrides) {
      const before = source?.members.find(
        (item) => item.packageKey === override.packageKey && item.kind === override.kind
      );
      const after = proposedMembers.find(
        (item) => item.packageKey === override.packageKey && item.kind === override.kind
      );
      if (!before || !after || before.versionDigest !== after.versionDigest)
        throw new CatalogConflictError(
          'Plugin update conflicts with a locally overridden source member.'
        );
    }
  }
  const layout = ensureWorkspaceLayout(input.dataRoot, input.workspaceId);
  materializeSnapshot(
    join(layout.catalogPluginSnapshots, pluginId, packageTree.digest.slice('sha256:'.length)),
    packageTree.entries
  );
  let catalog = current;
  const members = proposedMembers;
  for (const skill of skills) {
    const imported = importWorkspaceSkill({
      activate: false,
      baseCatalog: catalog,
      createdAt: input.createdAt,
      dataRoot: input.dataRoot,
      displayName: skill.displayName,
      expectedRevision: input.expectedRevision,
      id: skill.id,
      persist: false,
      pluginMemberKey: skill.packageKey,
      pluginVersionDigest: packageTree.digest,
      producer: input.producer,
      sourceSubpath: skill.packageKey,
      tree: skill.tree,
      workspaceId: input.workspaceId,
    });
    catalog = imported.catalog;
  }
  for (const mcp of mcpMembers) {
    const created = createMcpConfig({
      baseCatalog: catalog,
      createdAt: input.createdAt,
      dataRoot: input.dataRoot,
      declaration: mcp.declaration,
      displayName: mcp.displayName,
      expectedRevision: input.expectedRevision,
      id: mcp.id,
      packageRootDigest: packageTree.digest,
      persist: false,
      pluginMemberKey: mcp.packageKey,
      pluginVersionDigest: packageTree.digest,
      owner: { kind: 'workspace', workspaceId: input.workspaceId },
    });
    catalog = created.catalog;
  }
  const version: PluginVersionRecord = history.find(
    (item) => item.digest === packageTree.digest
  ) ?? {
    createdAt: input.createdAt,
    digest: packageTree.digest,
    digestFormat: 'openkit-tree-v1',
    entryId: pluginId,
    members,
    provenance: { sourceCommit: null, uploadedSourceId: packageTree.digest },
    publisherLabel: parsed.publisherLabel,
  };
  const selectedPackageKeys = [
    ...(input.selectedPackageKeys ?? members.map((member) => member.packageKey)),
  ];
  const installation: PluginInstallationRecord | undefined = input.install
    ? {
        ...existingInstallation,
        memberOverrides: existingInstallation?.memberOverrides ?? [],
        pluginId: pluginId,
        selectedPackageKeys,
        versionDigest: version.digest,
      }
    : undefined;
  const touchedTargets: CatalogTargetRef[] = [
    { targetKind: 'plugin', targetId: pluginId },
    ...skills.map((skill) => ({ targetKind: 'skill' as const, targetId: skill.id })),
    ...mcpMembers.map((mcp) => ({ targetKind: 'mcp' as const, targetId: mcp.id })),
  ];
  const nextCatalog: ResourceCatalogDocument = {
    ...catalog,
    plugins: {
      ...catalog.plugins,
      entries: catalog.plugins.entries.some((entry) => entry.id === pluginId)
        ? catalog.plugins.entries.map((entry) =>
            entry.id === pluginId
              ? { ...entry, description: parsed.description, displayName: parsed.displayName }
              : entry
          )
        : [
            ...catalog.plugins.entries,
            {
              availability: 'available',
              description: parsed.description,
              displayName: parsed.displayName,
              id: pluginId,
            },
          ],
      installations: installation
        ? [
            ...catalog.plugins.installations.filter((item) => item.pluginId !== pluginId),
            installation,
          ]
        : catalog.plugins.installations,
      versions: catalog.plugins.versions.some(
        (item) => item.entryId === pluginId && item.digest === version.digest
      )
        ? catalog.plugins.versions
        : [...catalog.plugins.versions, version],
    },
  };
  if (input.persist === false) {
    return { catalog: nextCatalog, diagnostics: parsed.diagnostics, touchedTargets, version };
  }
  catalog = publishWorkspaceResourceCatalog({
    catalog: nextCatalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: touchedTargets,
          },
        }
      : {}),
    workspaceId: input.workspaceId,
  });
  return { catalog, diagnostics: parsed.diagnostics, touchedTargets, version };
}

/** Projects enabled MCP bindings into the Gateway's effective catalog. */
export function projectEffectiveWorkspaceMcpCatalog(
  catalog: ResourceCatalogDocument
): WorkspaceMcpServerCatalog {
  const servers: WorkspaceMcpServer[] = [];
  for (const binding of catalog.mcp.bindings) {
    const entry = catalog.mcp.entries.find((item) => item.id === binding.entryId);
    const version = catalog.mcp.versions.find(
      (item) => item.entryId === binding.entryId && item.digest === entry?.currentVersionDigest
    );
    if (
      !entry ||
      entry.availability !== 'available' ||
      !version ||
      version.declaration.kind !== 'http'
    ) {
      continue;
    }
    servers.push({
      ...effectiveMcpServer(binding, version),
      ...(catalog.scope === 'server' ? { scope: 'server' as const } : {}),
    });
  }
  return { schemaVersion: 1, servers };
}

/** Resolves one Skill snapshot directory for worker supply. */
export function skillSnapshotPath(
  dataRoot: string,
  workspaceId: string,
  entryId: string,
  digest: string
): string {
  const layout = ensureWorkspaceLayout(dataRoot, workspaceId);
  return join(layout.catalogSkillSnapshots, entryId, digest.slice('sha256:'.length));
}

/** Resolves the catalog path without creating or reviving a Workspace. */
export function catalogDocumentPath(dataRoot: string, workspaceId: string): string {
  return resolveDataRootPath(dataRoot, 'workspaces', workspaceId, 'catalog', 'catalog.json');
}

/** Resolves the same catalog layout under its trusted owner. */
export function resourceCatalogDocumentPath(dataRoot: string, owner: ResourceCatalogOwner): string {
  return owner.kind === 'workspace'
    ? catalogDocumentPath(dataRoot, owner.workspaceId)
    : resolveDataRootPath(dataRoot, 'server', 'catalog', 'catalog.json');
}

/** Returns true when canonical payloads survive without their owner document. */
function catalogHasPublishedResidue(root: string): boolean {
  return ['skill-snapshots', 'plugin-snapshots', 'mcp-data'].some((name) =>
    directoryContainsFiles(join(root, name))
  );
}

/** Shares one installation key, preserving retained binding identity across later versions. */
function mcpDataKey(
  catalog: ResourceCatalogDocument,
  owner: ResourceCatalogOwner,
  id: string
): string {
  if (owner.kind === 'server') return `server_mcp_${id}`;
  const installations = catalog.plugins.installations.filter((installation) => {
    const source = catalog.plugins.versions.find(
      (version) =>
        version.entryId === installation.pluginId && version.digest === installation.versionDigest
    );
    return source?.members.some((member) => member.kind === 'mcp' && member.catalogId === id);
  });
  if (installations.length > 1)
    throw new CatalogConflictError('MCP entry has ambiguous installation ownership.');
  const installation = installations[0];
  if (!installation) return `mcp_${owner.workspaceId}_${id}`;
  const memberIds = new Set(
    catalog.plugins.versions
      .filter((version) => version.entryId === installation.pluginId)
      .flatMap((version) =>
        version.members.filter((member) => member.kind === 'mcp').map((member) => member.catalogId)
      )
  );
  const keys = new Set(
    catalog.mcp.bindings
      .filter((binding) => memberIds.has(binding.entryId))
      .map((binding) => binding.packageDataKey)
  );
  if (keys.size > 1)
    throw new CatalogConflictError('MCP installation has inconsistent retained data keys.');
  return keys.values().next().value ?? `plugin_${owner.workspaceId}_${installation.pluginId}`;
}

// Workspace data keys and their durable directory ownership survive transport retirement.
function prepareMcpData(dataRoot: string, owner: ResourceCatalogOwner, key: string): void {
  if (owner.kind === 'workspace') {
    ensureCanonicalDirectory(
      join(ensureWorkspaceLayout(dataRoot, owner.workspaceId).catalogMcpData, key),
      0o777
    );
  }
}

/** Joins current shared supply without copying Server declarations into Workspace authority. */
export function composeWorkspaceMcpCatalog(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly workspaceCatalog?: WorkspaceMcpServerCatalog;
}): WorkspaceMcpServerCatalog {
  // An unpublished Server adds no dependency or read-side layout effect to the admitted Workspace view.
  if (
    input.workspaceCatalog &&
    !existsSync(resourceCatalogDocumentPath(input.dataRoot, { kind: 'server' }))
  ) {
    return {
      schemaVersion: 1,
      servers: input.workspaceCatalog.servers.filter(
        (entry) => entry.scope !== 'server' && entry.transport.kind === 'http'
      ),
    };
  }
  return joinMcpServers(
    loadResourceCatalog(input.dataRoot, { kind: 'workspace', workspaceId: input.workspaceId }),
    loadResourceCatalog(input.dataRoot, { kind: 'server' }),
    input.workspaceCatalog
  );
}

/** Local identity hides the shared binding even after removal. Disabling is a separate veto. */
export function hiddenServerMcpIds(
  local: ResourceCatalogDocument,
  admitted?: WorkspaceMcpServerCatalog
): ReadonlySet<string> {
  return new Set([
    ...local.mcp.entries.map((entry) => entry.id),
    ...local.mcp.disabledServerIds,
    ...(admitted?.servers.filter((entry) => entry.scope !== 'server').map((entry) => entry.id) ??
      []),
  ]);
}

/**
 * The tool servers that a Workspace can use: its own, and those of the Server that no entry of the
 * Workspace hides or turns off.
 *
 * @param admitted The own servers as the configuration admitted them, when they replace the stored ones.
 */
export function joinMcpServers(
  local: ResourceCatalogDocument,
  server: ResourceCatalogDocument,
  admitted?: WorkspaceMcpServerCatalog
): WorkspaceMcpServerCatalog {
  const shadowed = hiddenServerMcpIds(local, admitted);
  return {
    schemaVersion: 1,
    servers: [
      ...(admitted ?? projectEffectiveWorkspaceMcpCatalog(local)).servers.filter(
        (entry) => entry.scope !== 'server' && entry.transport.kind === 'http'
      ),
      ...projectEffectiveWorkspaceMcpCatalog(server).servers.filter(
        (entry) => !shadowed.has(entry.id)
      ),
    ],
  };
}

/** Validates shared-MCP disable preconditions without publishing the catalog. */
export function inspectSharedMcpSetDisabled(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly expectedRevision: number;
}): ResourceCatalogDocument {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const current = input.baseCatalog ?? readResourceCatalog(input.dataRoot, owner);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  return current;
}

/** Disables or restores a shared entry through the consuming Workspace's existing CAS owner. */
export function setSharedMcpDisabled(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly mcpId: string;
  readonly disabled: boolean;
  readonly expectedRevision: number;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
}): ResourceCatalogDocument {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const current = inspectSharedMcpSetDisabled(input);
  const disabledServerIds = current.mcp.disabledServerIds.filter((id) => id !== input.mcpId);
  if (input.disabled) disabledServerIds.push(input.mcpId);
  const nextCatalog: ResourceCatalogDocument = {
    ...current,
    mcp: { ...current.mcp, disabledServerIds },
  };
  if (input.persist === false) {
    return nextCatalog;
  }
  return publishResourceCatalog({
    ...input,
    owner,
    catalog: nextCatalog,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'shared-mcp-disable', targetId: input.mcpId }],
          },
        }
      : {}),
  });
}

/** Validates MCP removal preconditions without publishing the catalog. */
export function inspectMcpRemove(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly owner: ResourceCatalogOwner;
  readonly mcpId: string;
  readonly expectedRevision: number;
}): ResourceCatalogDocument {
  const current = input.baseCatalog ?? readResourceCatalog(input.dataRoot, input.owner);
  if (current.revision !== input.expectedRevision) throw new CatalogConflictError();
  if (!current.mcp.entries.some((entry) => entry.id === input.mcpId))
    throw new CatalogNotFoundError('MCP entry not found.');
  return current;
}

/** Tombstones a scope-owned MCP entry without deleting versions or reviving its binding. */
export function removeMcpEntry(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly owner: ResourceCatalogOwner;
  readonly mcpId: string;
  readonly expectedRevision: number;
  readonly persist?: boolean;
  readonly publicationAuditAdmissionId?: string | undefined;
}): ResourceCatalogDocument {
  const current = inspectMcpRemove(input);
  const nextCatalog: ResourceCatalogDocument = {
    ...current,
    mcp: {
      ...current.mcp,
      bindings: current.mcp.bindings.map((binding) => {
        if (binding.entryId !== input.mcpId) return binding;
        const { personActions: _cleared, ...rest } = binding;
        return { ...rest, enabled: false, revision: binding.revision + 1 };
      }),
      entries: current.mcp.entries.map((entry) =>
        entry.id === input.mcpId
          ? { ...entry, availability: 'removed' as const, currentVersionDigest: null }
          : entry
      ),
    },
  };
  if (input.persist === false) {
    return nextCatalog;
  }
  return publishResourceCatalog({
    ...input,
    catalog: nextCatalog,
    ...(input.publicationAuditAdmissionId
      ? {
          publicationAudit: {
            admissionAuditEventId: input.publicationAuditAdmissionId,
            targets: [{ targetKind: 'mcp', targetId: input.mcpId }],
          },
        }
      : {}),
  });
}

/** Writes one validated API tree into a confined root. */
export function materializeCatalogTree(
  root: string,
  tree: readonly CatalogTreeFile[],
  bounds?: Parameters<typeof hashOpenKitTreeEntries>[1]
): OpenKitTreeEntry[] {
  const entries = treeFilesToEntries(tree);
  hashOpenKitTreeEntries(entries, bounds);
  materializePrivateTreeSync(root, entries);
  return entries;
}

/**
 * Replaces the Workspace MCP module with one effective Gateway catalog.
 *
 * @param input Data root, Workspace, and current effective servers.
 * @returns Published catalog document.
 */
export function replaceWorkspaceEffectiveMcpCatalog(input: {
  readonly catalog: WorkspaceMcpServerCatalog;
  readonly createdAt?: string;
  readonly dataRoot: string;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  const current = readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  const createdAt = input.createdAt ?? new Date().toISOString();
  const entries: ResourceCatalogDocument['mcp']['entries'] = [];
  const versions: ResourceCatalogDocument['mcp']['versions'] = [];
  const bindings: ResourceCatalogDocument['mcp']['bindings'] = [];
  for (const server of input.catalog.servers) {
    if (server.id === 'openkit-generative') {
      throw new CatalogForbiddenError('Catalog id is reserved for a built-in Worker MCP surface.');
    }
    const declaration: McpValidatedDeclaration = {
      endpoint: server.transport.endpoint,
      headers: { ...server.transport.headers },
      kind: 'http',
    };
    const packageRootDigest = server.packageRootDigest ?? null;
    const digest = digestMcpConfig(declaration, packageRootDigest);
    const packageDataKey = `mcp_${server.id}`;
    prepareMcpData(
      input.dataRoot,
      { kind: 'workspace', workspaceId: input.workspaceId },
      packageDataKey
    );
    entries.push({
      availability: 'available',
      currentVersionDigest: digest,
      displayName: server.id,
      id: server.id,
    });
    versions.push({
      createdAt,
      declaration,
      digest,
      digestFormat: 'openkit-mcp-config-v1',
      entryId: server.id,
      packageRootDigest,
      pluginVersionDigest: null,
      provenance: {
        pluginMemberKey: null,
        sourceCommit: null,
        uploadedSourceId: null,
      },
      publisherLabel: null,
    });
    bindings.push({
      allowedTools: [...server.allowedTools],
      credentialBindings: [...server.credentialBindings],
      enabled: server.enabled,
      entryId: server.id,
      packageDataKey,
      pinnedSchemaSnapshotId: server.pinnedSchemaSnapshotId,
      revision: 1,
      schemaPolicy: server.schemaPolicy,
      timeoutMs: server.timeoutMs,
    });
  }
  return publishWorkspaceResourceCatalog({
    catalog: {
      ...current,
      mcp: { ...current.mcp, bindings, entries, versions },
    },
    dataRoot: input.dataRoot,
    expectedRevision: current.revision,
    workspaceId: input.workspaceId,
  });
}

/** Project one canonical declaration at the shared Gateway connection seam without asserting Worker admission. */
export function mcpTransportFromDeclaration(declaration: McpValidatedDeclaration) {
  return {
    endpoint: declaration.endpoint,
    headers: { ...declaration.headers },
    kind: 'http' as const,
  };
}

/**
 * Builds the Gateway-facing MCP server from one version and binding.
 *
 * @param binding Current binding.
 * @param version Selected configuration version, including package-root identity.
 * @returns Effective server entry.
 */
function effectiveMcpServer(
  binding: McpBindingRecord,
  version: McpConfigVersionRecord
): WorkspaceMcpServer {
  const transport = mcpTransportFromDeclaration(version.declaration);
  return {
    allowedTools: [...binding.allowedTools],
    credentialBindings: [...binding.credentialBindings],
    enabled: binding.enabled,
    id: binding.entryId,
    packageRootDigest: version.packageRootDigest,
    componentVersionDigest: version.digest,
    bindingRevision: binding.revision,
    lineage: {
      pluginMemberKey: version.provenance.pluginMemberKey,
      pluginVersionDigest: version.pluginVersionDigest,
    },
    pinnedSchemaSnapshotId: binding.pinnedSchemaSnapshotId,
    schemaPolicy: binding.schemaPolicy,
    timeoutMs: binding.timeoutMs,
    transport,
  };
}

/** Parses the captured package bytes; source mutation cannot change admitted members. */
function parsePluginPackage(packageEntries: readonly OpenKitTreeEntry[]): {
  diagnostics: Array<{ packageKey: string; reason: string }>;
  description: string | null;
  displayName: string;
  mcp: Array<{
    declaration: McpValidatedDeclaration;
    displayName: string;
    packageKey: string;
  }>;
  publisherLabel: string | null;
  skills: Array<{ displayName: string; packageKey: string; tree: CatalogTreeFile[] }>;
} {
  const readJson = (path: string, required: boolean): Record<string, unknown> | null => {
    const entry = packageEntries.find((item) => item.path === path);
    if (!entry) {
      if (required) throw new CatalogInputError(`Agent Plugin requires ${path}.`);
      return null;
    }
    if (entry.kind === 0)
      throw new CatalogInputError(`Agent Plugin ${path} must be a regular file.`);
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(entry.content));
    } catch (cause) {
      throw new CatalogInputError(`Agent Plugin ${path} must contain valid UTF-8 JSON.`, { cause });
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      throw new CatalogInputError(`Agent Plugin ${path} must contain an object.`);
    return value as Record<string, unknown>;
  };
  const pluginJson = readJson('plugin.json', true)!;
  if (pluginJson.$schema !== 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json')
    throw new CatalogInputError('Unsupported Agent Plugin format version.');
  const manifest = z
    .object({
      name: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/)
        .refine((value) => !value.includes('--') && !value.includes('..')),
      description: z.string().optional(),
      version: z.string().optional(),
      author: z
        .object({
          name: z.string().optional(),
          email: z.string().optional(),
          url: z.string().optional(),
        })
        .strict()
        .optional(),
      homepage: z.string().optional(),
      repository: z.string().optional(),
      license: z.string().optional(),
      keywords: z.array(z.string()).optional(),
    })
    .safeParse(pluginJson);
  if (!manifest.success) throw new CatalogInputError('Invalid Agent Plugin manifest.');
  const displayName = manifest.data.name;
  const skills: Array<{
    displayName: string;
    packageKey: string;
    tree: CatalogTreeFile[];
  }> = [];
  for (const root of packageEntries.filter((entry) =>
    /^skills\/[^/]+\/SKILL\.md$/.test(entry.path)
  )) {
    const name = root.path.split('/')[1]!;
    const prefix = `skills/${name}/`;
    const entries = packageEntries
      .filter((entry) => entry.path.startsWith(prefix))
      .map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }));
    // Validate every component before any package or component payload becomes canonical.
    hashOpenKitTreeEntries(entries);
    validateSkillTree(entries);
    skills.push({
      displayName: name,
      packageKey: `skills/${name}`,
      tree: entries.map((entry) => ({
        ...(entry.content ? { contentBase64: entry.content.toString('base64') } : {}),
        executable: entry.kind === 2,
        kind: entry.kind === 0 ? 'directory' : 'file',
        path: entry.path,
      })),
    });
  }
  const mcp: Array<{
    declaration: McpValidatedDeclaration;
    displayName: string;
    packageKey: string;
  }> = [];
  const diagnostics: Array<{ packageKey: string; reason: string }> = [];
  let mcpJson: Record<string, unknown> | null = null;
  try {
    mcpJson = readJson('mcp.json', false);
    if (
      mcpJson &&
      (mcpJson.$schema !== 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json' ||
        Object.keys(mcpJson).some((key) => key !== '$schema' && key !== 'mcpServers'))
    )
      throw new CatalogInputError('Unsupported or invalid Agent Plugin MCP format version.');
    if (
      mcpJson &&
      (typeof mcpJson.mcpServers !== 'object' ||
        mcpJson.mcpServers === null ||
        Array.isArray(mcpJson.mcpServers))
    )
      throw new CatalogInputError('Agent Plugin mcpServers must contain an object.');
  } catch (error) {
    if (!(error instanceof CatalogInputError)) throw error;
    diagnostics.push({ packageKey: 'mcp', reason: error.message });
    mcpJson = null;
  }
  for (const [key, server] of Object.entries(mcpJson?.mcpServers ?? {})) {
    try {
      if (server === null || typeof server !== 'object' || Array.isArray(server))
        throw new CatalogInputError('Agent Plugin MCP declarations must contain objects.');
      mcp.push({
        declaration: pluginMcpDeclaration(server as Record<string, unknown>),
        displayName: key,
        packageKey: `mcp/${key}`,
      });
    } catch (error) {
      // Only fixed management reasons leave the parser; declarations can contain private data.
      if (!(error instanceof CatalogInputError) && !(error instanceof ZodError)) throw error;
      diagnostics.push({
        packageKey: `mcp/${key}`,
        reason:
          error instanceof CatalogInputError
            ? error.message
            : 'Invalid Agent Plugin MCP declaration.',
      });
    }
  }
  return {
    diagnostics,
    description: manifest.data.description || null,
    displayName,
    mcp,
    publisherLabel: manifest.data.version || null,
    skills,
  };
}

/** Maps a public MCP declaration into the local validated transport. */
function pluginMcpDeclaration(server: Record<string, unknown>): McpValidatedDeclaration {
  if (Object.hasOwn(server, 'auth')) {
    throw new CatalogInputError(
      'Upstream OAuth connection required; NanoCore OAuth onboarding and refresh are not implemented'
    );
  }
  if (Object.hasOwn(server, 'query'))
    throw new CatalogInputError('MCP HTTP query options are unsupported.');
  if (server.type !== 'streamable-http')
    throw new CatalogInputError('Unsupported Agent Plugin MCP transport. Use Streamable HTTP.');
  const allowed = ['type', 'url', 'headers'];
  if (Object.keys(server).some((key) => !allowed.includes(key)))
    throw new CatalogInputError('Unsupported Agent Plugin MCP declaration field.');
  return McpHttpDeclarationSchema.parse({
    endpoint: server.url,
    headers: server.headers,
    kind: 'http',
  });
}

/** Validates authored Skill metadata without changing payload bytes or granting tool authority. */
function validateSkillTree(entries: readonly OpenKitTreeEntry[]): void {
  const root = entries.find((entry) => entry.path === 'SKILL.md');
  if (!root || root.kind === 0)
    throw new CatalogInputError('Skill admission requires a root SKILL.md regular file.');
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(root.content);
    parseEcosystemSkillHeader(content);
  } catch (error) {
    if (error instanceof TypeError || error instanceof SkillSourceInputError)
      throw new CatalogInputError(
        'Skill SKILL.md requires valid UTF-8 and Agent Skills YAML metadata.',
        { cause: error }
      );
    throw error;
  }
}

/** Builds retained inventory metadata. */
function inventoryFromEntries(
  entries: readonly OpenKitTreeEntry[]
): SkillVersionRecord['inventory'] {
  return entries.map((entry) => ({
    executable: entry.kind === 2,
    kind: entry.kind === 0 ? 'directory' : 'file',
    path: entry.path,
    sha256:
      entry.kind === 0
        ? null
        : `sha256:${createHash('sha256')
            .update(entry.content ?? Buffer.alloc(0))
            .digest('hex')}`,
    size: entry.kind === 0 ? 0 : (entry.content?.length ?? 0),
  }));
}

/** Stable catalog id from a display name. */
export function skillIdFromDisplayName(value: string): string {
  const normalized = value
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '');
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(normalized)) {
    throw new CatalogInputError(`Cannot derive a catalog id from name: ${value}`);
  }
  return normalized;
}

/** Validates an in-memory Agent Plugin upload tree without touching the filesystem. */
export function inspectPluginPackageTree(tree: readonly CatalogTreeFile[]): {
  readonly digest: string;
  readonly displayName: string;
  readonly diagnostics: Array<{ packageKey: string; reason: string }>;
} {
  const entries = treeFilesToEntries(tree);
  const digest = hashOpenKitTreeEntries(entries, {
    maxBytes: 64 * 1024 * 1024,
    maxEntries: 4_096,
  });
  const parsed = parsePluginPackage(entries);
  return {
    digest,
    displayName: parsed.displayName,
    diagnostics: parsed.diagnostics,
  };
}

/** Resolves the plugin and member targets a plugin import touches without enforcing `expectedRevision`. */
export function resolvePluginImportTargets(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly pluginId?: string;
  readonly memberIds?: Readonly<Record<string, string>>;
  readonly tree: readonly CatalogTreeFile[];
  readonly workspaceId: string;
}): readonly CatalogTargetRef[] {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  const parsed = parsePluginPackage(treeFilesToEntries(input.tree));
  const parsedId = ResourceCatalogIdSchema.safeParse(input.pluginId ?? parsed.displayName);
  if (!parsedId.success) {
    throw new CatalogInputError('Plugin catalog id requires explicit remapping.');
  }
  const pluginId = parsedId.data;
  const mapping = new Map<string, string>();
  for (const version of current.plugins.versions.filter((item) => item.entryId === pluginId)) {
    for (const member of version.members) {
      if (!mapping.has(member.packageKey)) {
        mapping.set(member.packageKey, member.catalogId);
      }
    }
  }
  const targets: CatalogTargetRef[] = [{ targetKind: 'plugin', targetId: pluginId }];
  for (const skill of parsed.skills) {
    const id = ResourceCatalogIdSchema.safeParse(
      input.memberIds?.[skill.packageKey] ?? mapping.get(skill.packageKey) ?? skill.displayName
    );
    if (id.success) {
      targets.push({ targetKind: 'skill', targetId: id.data });
    }
  }
  for (const mcp of parsed.mcp) {
    const id = ResourceCatalogIdSchema.safeParse(
      input.memberIds?.[mcp.packageKey] ?? mapping.get(mcp.packageKey) ?? mcp.displayName
    );
    if (id.success) {
      targets.push({ targetKind: 'mcp', targetId: id.data });
    }
  }
  return targets;
}

/** Validates Agent Plugin import preconditions in memory without staging snapshots or publishing. */
export function inspectWorkspacePluginImport(input: {
  readonly baseCatalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly expectedRevision: number;
  readonly install: boolean;
  readonly pluginId?: string;
  readonly memberIds?: Readonly<Record<string, string>>;
  readonly selectedPackageKeys?: readonly string[];
  readonly tree: readonly CatalogTreeFile[];
  readonly workspaceId: string;
}): {
  readonly pluginId: string;
  readonly digest: string;
  readonly diagnostics: Array<{ packageKey: string; reason: string }>;
  readonly touchedTargets: readonly CatalogTargetRef[];
} {
  const current =
    input.baseCatalog ?? readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
  if (current.revision !== input.expectedRevision) {
    throw new CatalogConflictError();
  }
  const entries = treeFilesToEntries(input.tree);
  const digest = hashOpenKitTreeEntries(entries, {
    maxBytes: 64 * 1024 * 1024,
    maxEntries: 4_096,
  });
  const parsed = parsePluginPackage(entries);
  if (input.install && input.selectedPackageKeys) {
    for (const key of input.selectedPackageKeys) {
      const diagnostic = parsed.diagnostics.find(
        (item) => item.packageKey === key || (item.packageKey === 'mcp' && key.startsWith('mcp/'))
      );
      if (diagnostic) throw new CatalogInputError(`${key}: ${diagnostic.reason}`);
      if (![...parsed.skills, ...parsed.mcp].some((item) => item.packageKey === key))
        throw new CatalogInputError(`Unknown Agent Plugin member: ${key}.`);
    }
  }
  const parsedId = ResourceCatalogIdSchema.safeParse(input.pluginId ?? parsed.displayName);
  if (!parsedId.success)
    throw new CatalogInputError('Plugin catalog id requires explicit remapping.');
  const pluginId = parsedId.data;
  const existingPlugin = current.plugins.entries.find((item) => item.id === pluginId);
  if (existingPlugin && !input.pluginId && existingPlugin.displayName !== parsed.displayName)
    throw new CatalogConflictError(
      'Plugin name collides with another source; explicit remapping required.'
    );
  if (existingPlugin?.availability === 'removed') throw new CatalogNotFoundError('Plugin removed.');
  const history = current.plugins.versions.filter((item) => item.entryId === pluginId);
  const mapping = new Map<string, string>();
  for (const version of history) {
    for (const member of version.members) {
      const prior = mapping.get(member.packageKey);
      if (prior && prior !== member.catalogId)
        throw new CatalogConflictError(
          'Plugin member mapping is ambiguous; remapping requires inspection.'
        );
      mapping.set(member.packageKey, member.catalogId);
    }
  }
  const allMembers = [...parsed.skills, ...parsed.mcp];
  if (
    Object.keys(input.memberIds ?? {}).some(
      (key) => !allMembers.some((item) => item.packageKey === key)
    )
  )
    throw new CatalogInputError('Plugin remapping names an unknown member.');
  const assigned = new Set<string>();
  const memberId = (
    member: { packageKey: string; displayName: string },
    kind: 'skill' | 'mcp'
  ): string => {
    const prior = mapping.get(member.packageKey);
    const id = ResourceCatalogIdSchema.safeParse(
      input.memberIds?.[member.packageKey] ?? prior ?? member.displayName
    );
    if (!id.success)
      throw new CatalogInputError('Plugin member catalog id requires explicit remapping.');
    if (prior && prior !== id.data)
      throw new CatalogConflictError('Existing Plugin member mapping cannot be replaced.');
    const existingEntries = kind === 'skill' ? current.skills.entries : current.mcp.entries;
    const existing = existingEntries.find((item) => item.id === id.data);
    if (existing && (!prior || existing.availability === 'removed'))
      throw new CatalogConflictError(
        'Plugin member collides with another source; explicit remapping required.'
      );
    const key = `${kind}:${id.data}`;
    if (assigned.has(key))
      throw new CatalogConflictError(
        'Different Plugin members require distinct catalog ids; explicit remapping required.'
      );
    assigned.add(key);
    return id.data;
  };
  const skills = parsed.skills.map((skill) => ({ ...skill, id: memberId(skill, 'skill') }));
  const mcpMembers = parsed.mcp.map((mcp) => ({ ...mcp, id: memberId(mcp, 'mcp') }));
  const proposedMembers: PluginVersionRecord['members'] = [
    ...skills.map((skill) => ({
      catalogId: skill.id,
      kind: 'skill' as const,
      packageKey: skill.packageKey,
      versionDigest: validateCatalogTree(skill.tree).digest,
    })),
    ...mcpMembers.map((mcp) => ({
      catalogId: mcp.id,
      kind: 'mcp' as const,
      packageKey: mcp.packageKey,
      versionDigest: digestMcpConfig(mcp.declaration, digest),
    })),
  ];
  const existingInstallation = current.plugins.installations.find(
    (item) => item.pluginId === pluginId
  );
  if (input.install && existingInstallation) {
    const source = history.find((item) => item.digest === existingInstallation.versionDigest);
    for (const override of existingInstallation.memberOverrides) {
      const before = source?.members.find(
        (item) => item.packageKey === override.packageKey && item.kind === override.kind
      );
      const after = proposedMembers.find(
        (item) => item.packageKey === override.packageKey && item.kind === override.kind
      );
      if (!before || !after || before.versionDigest !== after.versionDigest)
        throw new CatalogConflictError(
          'Plugin update conflicts with a locally overridden source member.'
        );
    }
  }
  const touchedTargets: CatalogTargetRef[] = [
    { targetKind: 'plugin', targetId: pluginId },
    ...skills.map((skill) => ({ targetKind: 'skill' as const, targetId: skill.id })),
    ...mcpMembers.map((mcp) => ({ targetKind: 'mcp' as const, targetId: mcp.id })),
  ];
  return { pluginId, digest, diagnostics: parsed.diagnostics, touchedTargets };
}

/** Projects redacted plugin entries from a loaded resource catalog. */
export function pluginEntries(catalog: ResourceCatalogDocument) {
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

/** Projects exact immutable Skill version metadata without retained descriptive annotations. */
export function publicSkillVersion(version: SkillVersionRecord) {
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

/** Projects Skill candidate lineage and its exact retained decision. */
export function publicSkillCandidate(candidate: SkillCandidateRecord) {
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

/** Projects redacted MCP entries from a loaded resource catalog. */
export function mcpEntries(catalog: ReturnType<typeof loadResourceCatalog>) {
  return catalog.mcp.entries.map((entry) => {
    const version = catalog.mcp.versions.find(
      (item) => item.entryId === entry.id && item.digest === entry.currentVersionDigest
    );
    const binding = catalog.mcp.bindings.find((item) => item.entryId === entry.id);
    return {
      availability: entry.availability,
      allowedTools: binding?.allowedTools ?? [],
      bindingRevision: binding?.revision ?? 0,
      currentVersionDigest: entry.currentVersionDigest,
      displayName: entry.displayName,
      enabled: version?.declaration.kind === 'http' && binding?.enabled === true,
      id: entry.id,
      schemaPolicy: binding?.schemaPolicy ?? null,
      timeoutMs: binding?.timeoutMs ?? null,
      transportKind: version?.declaration.kind ?? null,
      versions: catalog.mcp.versions
        .filter((item) => item.entryId === entry.id)
        .map((item) => ({
          createdAt: item.createdAt,
          digest: item.digest,
          transportKind: item.declaration.kind,
        })),
    };
  });
}
