import { join } from 'node:path';
import {
  AGENT_RESOURCE_CATALOG_FEATURE,
  type PortableAgentResourceCatalog,
  type PortableCatalogTreeFile,
  type PortableSkillPayload,
  parsePortableAgentResourceCatalog,
  type ResourceCatalogDocument,
} from '@openkit/config-schema';
import type { ResourceCatalogOwner } from '@openkit/config-schema/action-declaration';
import { readResourceCatalogAt, verifySkillSnapshotAt } from './resource-catalog.js';
import { type ConfigReadSqlHandle, readSupplyCatalogDocumentInTx } from './supply-catalog-sql.js';

/** Inventory path for the portable catalog projection. */
export const AGENT_RESOURCE_CATALOG_EXPORT_PATH = 'records/agent-resource-catalog.json';

/** Required feature emitted on every Workspace export from this implementation. */
export const WORKSPACE_EXPORT_CATALOG_FEATURE = AGENT_RESOURCE_CATALOG_FEATURE;

/** Captured Skill payload plus its export-relative path. */
export interface CapturedSkillPayload {
  /** Export-relative payload path. */
  readonly path: string;
  /** Retained Skill tree. */
  readonly payload: PortableSkillPayload;
}

/** Projected catalog plus retained Skill payloads for one Workspace export. */
export interface WorkspaceCatalogExportProjection {
  /** Strict whitelist catalog projection. */
  readonly catalog: PortableAgentResourceCatalog;
  /** Retained Skill trees keyed by export path. */
  readonly payloads: readonly CapturedSkillPayload[];
}

/**
 * Projects an already-loaded `ResourceCatalogDocument` into the portable export form, verifying
 * every retained Skill tree under `catalogRoot`.
 */
export function projectCatalogExportFromDocument(
  catalog: ResourceCatalogDocument,
  catalogRoot: string,
  options?: { readonly missingAsIntegrity?: boolean }
): WorkspaceCatalogExportProjection {
  const portable = parsePortableAgentResourceCatalog({
    lightApps: {
      entries: catalog.lightApps.entries.map(({ currentDigest, ...entry }) => ({
        ...entry,
        sourceCurrentDigest: currentDigest,
      })),
      pins: catalog.lightApps.pins,
      versions: catalog.lightApps.versions,
    },
    mcp: {
      entries: catalog.mcp.entries.map(({ currentVersionDigest: _current, ...entry }) => entry),
      versions: catalog.mcp.versions.map((version) => ({
        contentUnavailable: true as const,
        createdAt: version.createdAt,
        digest: version.digest,
        digestFormat: version.digestFormat,
        entryId: version.entryId,
        pluginVersionDigest: version.pluginVersionDigest,
        provenance: version.provenance,
        publisherLabel: version.publisherLabel,
      })),
    },
    plugins: {
      entries: catalog.plugins.entries,
      versions: catalog.plugins.versions,
    },
    schemaVersion: 1,
    skills: {
      candidates: catalog.skills.candidates,
      entries: catalog.skills.entries.map((entry) => ({
        availability: entry.availability,
        description: entry.description,
        displayName: entry.displayName,
        id: entry.id,
        sourceCurrentDigest: entry.currentDigest,
      })),
      pins: catalog.skills.pins,
      versions: catalog.skills.versions,
    },
  });
  return {
    catalog: portable,
    payloads: catalog.skills.versions
      .filter((version) => version.contentState === 'retained')
      .map((version) => {
        const entries = verifySkillSnapshotAt(catalogRoot, version, options?.missingAsIntegrity);
        return {
          path: skillPayloadExportPath(version.entryId, version.digest),
          payload: {
            digest: version.digest,
            entryId: version.entryId,
            tree: entries.map(treeEntryToPortable),
          },
        };
      }),
  };
}

/**
 * Projects a live SQLite Supply catalog (`supply.catalog/default`, `skill_candidates`,
 * `supply_payload_state`) into the portable Workspace export shape without reading `catalog.json`.
 */
export function projectCatalogExportInTx(
  tx: ConfigReadSqlHandle,
  catalogRoot: string,
  owner: ResourceCatalogOwner
): WorkspaceCatalogExportProjection {
  const catalog = readSupplyCatalogDocumentInTx(tx, owner);
  return projectCatalogExportFromDocument(catalog, catalogRoot, { missingAsIntegrity: true });
}

/**
 * Legacy file-backed projection reading `catalog.json` directly. Retained only for stopped-root
 * inspection and legacy unit tests; live exports use `projectCatalogExportInTx`.
 */
export function projectCatalogExport(
  catalogRoot: string,
  owner: Parameters<typeof readResourceCatalogAt>[1]
): WorkspaceCatalogExportProjection {
  const catalog = readResourceCatalogAt(join(catalogRoot, 'catalog.json'), owner);
  return projectCatalogExportFromDocument(catalog, catalogRoot);
}

/** Export-relative path for one retained Skill tree. */
export function skillPayloadExportPath(entryId: string, digest: string): string {
  return `skill-payloads/${entryId}/${digest.slice('sha256:'.length)}.json`;
}

/** Converts one hashed tree entry into the portable Skill payload shape. */
function treeEntryToPortable(entry: {
  readonly content?: Buffer;
  readonly kind: 0 | 1 | 2;
  readonly path: string;
}): PortableCatalogTreeFile {
  if (entry.kind === 0) {
    return { kind: 'directory', path: entry.path };
  }
  return {
    contentBase64: (entry.content ?? Buffer.alloc(0)).toString('base64'),
    executable: entry.kind === 2,
    kind: 'file',
    path: entry.path,
  };
}
