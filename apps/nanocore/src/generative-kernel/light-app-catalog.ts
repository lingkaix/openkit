import {
  type CatalogProducer,
  type LightAppDefinitionEntryRecord,
  LightAppDefinitionEntryRecordSchema,
  type LightAppDefinitionPinRecord,
  LightAppDefinitionPinRecordSchema,
  type LightAppDefinitionVersionRecord,
  LightAppDefinitionVersionRecordSchema,
  type ResourceCatalogDocument,
  ResourceCatalogIdSchema,
} from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  LightAppAdmittedDefinitionSchema,
  type LightAppSchemaInput,
  LightAppSchemaInputSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  CatalogConflictError,
  CatalogInputError,
  CatalogNotFoundError,
  loadWorkspaceResourceCatalog,
  readWorkspaceResourceCatalog,
  validateLightAppDefinitionCatalog,
} from '../catalog/resource-catalog.js';
import {
  type ConfigReadSqlHandle,
  readSupplyCatalogDocumentInTx,
} from '../catalog/supply-catalog-sql.js';
import { admitLightAppDefinition } from './schema.js';

/** One exact definition and its immutable lineage, without business data or execution authority. */
export interface LightAppDefinitionExport {
  /** Exact export shape identity. */
  readonly schemaVersion: 1;
  /** Source entry; selection is historical on import. */
  readonly entry: LightAppDefinitionEntryRecord;
  /** Complete immutable definition history for this entry. */
  readonly versions: LightAppDefinitionVersionRecord[];
  /** Source pin, retained only as export provenance. */
  readonly pin: LightAppDefinitionPinRecord | null;
}

/** Workspace owner location for native template operations. */
interface CatalogScope {
  readonly catalog?: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly tx?: ConfigReadSqlHandle;
  readonly workspaceId: string;
}

/** Exact catalog identity within its Workspace. */
interface DefinitionScope extends CatalogScope {
  readonly entryId: string;
}

export const DefinitionExportSchema = z
  .object({
    schemaVersion: z.literal(1),
    entry: LightAppDefinitionEntryRecordSchema,
    versions: z.array(LightAppDefinitionVersionRecordSchema),
    pin: LightAppDefinitionPinRecordSchema.nullable(),
  })
  .strict();

/**
 * Admits a strict declarative template in one existing catalog publication.
 * Same-name authored reimports reuse retained identities; identical bytes keep their first history.
 *
 * @param input Exact definition, historical producer and optional future-use default selection.
 * @returns Candidate catalog and retained version for the registered command.
 * @throws CatalogInputError, CatalogConflictError or CatalogNotFoundError before publication.
 */
export function prepareDefinitionImport(
  input: DefinitionScope & {
    readonly expectedRevision: number;
    readonly displayName: string;
    readonly definition: LightAppSchemaInput;
    readonly parentDigest?: string | null;
    readonly producer: CatalogProducer;
    readonly createdAt: string;
    readonly selectDefault?: boolean;
  }
): { catalog: ResourceCatalogDocument; version: LightAppDefinitionVersionRecord } {
  const current = currentCatalog(input, input.expectedRevision);
  const id = inputValue(() => ResourceCatalogIdSchema.parse(input.entryId));
  const existing = current.lightApps.entries.find((entry) => entry.id === id);
  if (existing?.availability === 'removed')
    throw new CatalogNotFoundError(`Light App definition removed: ${id}`);
  const parentDigest =
    input.parentDigest === undefined ? (existing?.currentDigest ?? null) : input.parentDigest;
  const parent = current.lightApps.versions.find(
    (version) => version.entryId === id && version.digest === parentDigest
  );
  if (parentDigest !== null && !parent) {
    throw new CatalogNotFoundError(`Light App definition parent not found: ${id}/${parentDigest}`);
  }
  const definitionJson = inputValue(() => {
    const canonicalInput = canonicalJsonText(LightAppSchemaInputSchema.parse(input.definition));
    const inputDigest = definitionDigest(canonicalInput);
    const exactRetained = current.lightApps.versions.find(
      (version) =>
        version.entryId === id &&
        version.digest === inputDigest &&
        version.definitionJson === canonicalInput
    );
    // An exact retained definition already owns its IDs; reimport does not author new entities.
    if (exactRetained) return exactRetained.definitionJson;
    if (
      parentDigest === null &&
      current.lightApps.versions.some((version) => version.entryId === id)
    ) {
      throw new CatalogInputError('Select a parent/default before importing a revision.');
    }
    const previous = parent
      ? (JSON.parse(parent.definitionJson) as LightAppSchemaInput)
      : undefined;
    // Authored template reimports reuse same-name identities; explicit rename IDs remain unchanged.
    const definition = previous
      ? {
          ...input.definition,
          collections: input.definition.collections.map((collection) => {
            const prior = previous.collections.find((item) =>
              collection.id === undefined
                ? item.name === collection.name
                : item.id === collection.id
            );
            return {
              ...collection,
              id: collection.id ?? prior?.id,
              fields: collection.fields.map((field) => ({
                ...field,
                id: field.id ?? prior?.fields.find((item) => item.name === field.name)?.id,
              })),
            };
          }),
        }
      : input.definition;
    return canonicalJsonText(admitLightAppDefinition(definition, previous));
  });
  const digest = definitionDigest(definitionJson);
  const retained = current.lightApps.versions.find(
    (version) => version.entryId === id && version.digest === digest
  );
  const version =
    retained ??
    inputValue(() =>
      LightAppDefinitionVersionRecordSchema.parse({
        createdAt: input.createdAt,
        definitionJson,
        digest,
        entryId: id,
        parentDigest,
        producer: input.producer,
      })
    );
  const entry = inputValue(() =>
    LightAppDefinitionEntryRecordSchema.parse({
      availability: 'available',
      currentDigest: input.selectDefault ? digest : (existing?.currentDigest ?? null),
      displayName: input.displayName,
      id,
    })
  );
  const catalog = {
    ...current,
    lightApps: {
      ...current.lightApps,
      entries: existing
        ? current.lightApps.entries.map((item) => (item.id === id ? { ...item, ...entry } : item))
        : [...current.lightApps.entries, entry],
      versions: retained ? current.lightApps.versions : [...current.lightApps.versions, version],
    },
  };
  return {
    catalog,
    version: catalog.lightApps.versions.find(
      (item) => item.entryId === id && item.digest === digest
    )!,
  };
}

/** Lists definition identities and the exact catalog revision without reading business data. */
export function listWorkspaceLightAppDefinitions(input: CatalogScope): {
  revision: number;
  entries: LightAppDefinitionEntryRecord[];
} {
  const catalog = readCatalog(input);
  return { revision: catalog.revision, entries: catalog.lightApps.entries };
}

/** Reads one definition entry, immutable history and its current future-use pin. */
export function readWorkspaceLightAppDefinition(
  input: DefinitionScope
): Omit<LightAppDefinitionExport, 'schemaVersion'> & { revision: number } {
  const catalog = readCatalog(input);
  const entry = catalog.lightApps.entries.find((item) => item.id === input.entryId);
  if (!entry) throw new CatalogNotFoundError(`Light App definition not found: ${input.entryId}`);
  return {
    revision: catalog.revision,
    entry,
    versions: catalog.lightApps.versions.filter((version) => version.entryId === input.entryId),
    pin: catalog.lightApps.pins.find((pin) => pin.entryId === input.entryId) ?? null,
  };
}

/** Exports strict definition history and source selection as historical facts, with no live data. */
export function exportWorkspaceLightAppDefinition(
  input: DefinitionScope
): LightAppDefinitionExport {
  const { revision: _revision, ...definition } = readWorkspaceLightAppDefinition(input);
  return { schemaVersion: 1, ...definition };
}

/**
 * Imports verified history in one publication, optionally remapping only its catalog identity.
 * Source defaults and pins remain historical; existing target selection stays under its owner.
 *
 * @param input Exact exported history and optional explicit target catalog ID.
 * @returns Candidate catalog and target entry for the registered command.
 * @throws CatalogInputError for invalid history without changing the existing catalog.
 */
export function prepareDefinitionHistory(
  input: CatalogScope & {
    readonly expectedRevision: number;
    readonly export: LightAppDefinitionExport;
    readonly entryId?: string;
  }
): { catalog: ResourceCatalogDocument; entry: LightAppDefinitionEntryRecord } {
  const current = currentCatalog(input, input.expectedRevision);
  const exported = inputValue(() => DefinitionExportSchema.parse(input.export));
  const source = {
    ...current,
    lightApps: {
      entries: [exported.entry],
      versions: exported.versions,
      pins: exported.pin ? [exported.pin] : [],
    },
  };
  inputValue(() => {
    validateLightAppDefinitionCatalog(source);
    for (const version of exported.versions) {
      const definition = JSON.parse(version.definitionJson) as LightAppSchemaInput;
      // The retained definition is its own identity base: missing IDs fail instead of being allocated.
      const admitted = admitLightAppDefinition(definition, definition);
      if (canonicalJsonText(admitted) !== version.definitionJson) {
        throw new Error(
          `Light App history definition is not normalized: ${version.entryId}/${version.digest}`
        );
      }
    }
  });
  const id = inputValue(() => ResourceCatalogIdSchema.parse(input.entryId ?? exported.entry.id));
  const existing = current.lightApps.entries.find((entry) => entry.id === id);
  if (existing?.availability === 'removed')
    throw new CatalogNotFoundError(`Light App definition removed: ${id}`);
  const entry = existing ?? { ...exported.entry, id, currentDigest: null };
  const versions = [...current.lightApps.versions];
  for (const version of exported.versions) {
    if (!versions.some((retained) => retained.entryId === id && retained.digest === version.digest))
      versions.push({ ...version, entryId: id });
  }
  const catalog = {
    ...current,
    lightApps: {
      ...current.lightApps,
      entries: existing ? current.lightApps.entries : [...current.lightApps.entries, entry],
      versions,
    },
  };
  return { catalog, entry: catalog.lightApps.entries.find((item) => item.id === id)! };
}

/** Selects an exact template default for a later explicit app create or activation. */
export function prepareDefinitionDefault(
  input: DefinitionScope & {
    readonly expectedRevision: number;
    readonly digest: string;
    readonly expectedCurrentDigest?: string | null;
  }
): ResourceCatalogDocument {
  const current = currentCatalog(input, input.expectedRevision);
  const entry = requireVersion(current, input.entryId, input.digest).entry;
  if (
    Object.hasOwn(input, 'expectedCurrentDigest') &&
    entry.currentDigest !== input.expectedCurrentDigest
  )
    throw new CatalogConflictError('Light App definition default digest conflict.');
  return {
    ...current,
    lightApps: {
      ...current.lightApps,
      entries: current.lightApps.entries.map((item) =>
        item.id === input.entryId ? { ...item, currentDigest: input.digest } : item
      ),
    },
  };
}

/** Sets or clears an exact template pin without changing any existing app. */
export function prepareDefinitionPin(
  input: DefinitionScope & {
    readonly expectedRevision: number;
    readonly digest: string | null;
    readonly expectedPinDigest?: string | null;
  }
): ResourceCatalogDocument {
  const current = currentCatalog(input, input.expectedRevision);
  if (!current.lightApps.entries.some((entry) => entry.id === input.entryId))
    throw new CatalogNotFoundError(`Light App definition not found: ${input.entryId}`);
  const prior = current.lightApps.pins.find((pin) => pin.entryId === input.entryId);
  if (
    Object.hasOwn(input, 'expectedPinDigest') &&
    (prior?.digest ?? null) !== input.expectedPinDigest
  )
    throw new CatalogConflictError('Light App definition pin digest conflict.');
  if (input.digest !== null) requireVersion(current, input.entryId, input.digest);
  const pins = current.lightApps.pins.filter((pin) => pin.entryId !== input.entryId);
  if (input.digest !== null) pins.push({ ...prior, entryId: input.entryId, digest: input.digest });
  return { ...current, lightApps: { ...current.lightApps, pins } };
}

/** Resolves explicit digest, then pin, then default for one explicit future app operation. */
export function resolveWorkspaceLightAppDefinition(
  input: DefinitionScope & { readonly digest?: string }
): {
  version: LightAppDefinitionVersionRecord;
  definition: LightAppSchemaInput;
  selectionSource: 'explicit' | 'pin' | 'default';
} {
  const catalog = readCatalog(input);
  const pin = catalog.lightApps.pins.find((item) => item.entryId === input.entryId);
  const digest =
    input.digest ??
    pin?.digest ??
    catalog.lightApps.entries.find((entry) => entry.id === input.entryId)?.currentDigest;
  if (!digest)
    throw new CatalogNotFoundError(
      `Light App definition has no selected version: ${input.entryId}`
    );
  const { version } = requireVersion(catalog, input.entryId, digest);
  return {
    version,
    definition: LightAppAdmittedDefinitionSchema.parse(JSON.parse(version.definitionJson)),
    selectionSource: input.digest !== undefined ? 'explicit' : pin ? 'pin' : 'default',
  };
}

function readCatalog(input: CatalogScope): ResourceCatalogDocument {
  if (input.catalog) return input.catalog;
  if (input.tx) {
    return readSupplyCatalogDocumentInTx(input.tx, {
      kind: 'workspace',
      workspaceId: input.workspaceId,
    });
  }
  return loadWorkspaceResourceCatalog(input.dataRoot, input.workspaceId);
}

/** Reads the same-owner view and checks the caller's inspected revision before mutation. */
function currentCatalog(input: CatalogScope, expectedRevision: number): ResourceCatalogDocument {
  const catalog =
    input.catalog ??
    (input.tx
      ? readSupplyCatalogDocumentInTx(input.tx, {
          kind: 'workspace',
          workspaceId: input.workspaceId,
        })
      : readWorkspaceResourceCatalog(input.dataRoot, input.workspaceId));
  if (catalog.revision !== expectedRevision) throw new CatalogConflictError();
  return catalog;
}

/** Requires available retained content under its unchanged catalog identity. */
function requireVersion(catalog: ResourceCatalogDocument, entryId: string, digest: string) {
  const entry = catalog.lightApps.entries.find((item) => item.id === entryId);
  const version = catalog.lightApps.versions.find(
    (item) => item.entryId === entryId && item.digest === digest
  );
  if (entry?.availability !== 'available' || !version)
    throw new CatalogNotFoundError(`Light App definition version not found: ${entryId}/${digest}`);
  return { entry, version };
}

/** Hashes the exact canonical UTF-8 template bytes, without including mutable catalog selection. */
function definitionDigest(definitionJson: string): string {
  return `sha256:${sha256Hex(definitionJson)}`;
}

/** Converts refused request-derived values to the existing catalog input error. */
function inputValue<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new CatalogInputError(
      `Invalid Light App definition catalog input: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}
