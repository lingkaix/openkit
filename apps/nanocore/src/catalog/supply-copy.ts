import { join } from 'node:path';
import { digestOpenKitTree, type ResourceCatalogDocument } from '@openkit/config-schema';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { WorkspaceRecords, WorkspaceRestore } from '../storage/workspace-copy.js';
import {
  AGENT_RESOURCE_CATALOG_EXPORT_PATH,
  projectCatalogExport,
  WORKSPACE_EXPORT_CATALOG_FEATURE,
} from './catalog-portability.js';
import {
  type CatalogTargetRef,
  publishResourceCatalogAt,
  readResourceCatalogAt,
  verifySkillSnapshotAt,
} from './resource-catalog.js';
import {
  assertCatalogTargetsConfirmed,
  buildSupplyPublicationEvidence,
  prepareTargetsAt,
} from './supply-publication-proof.js';

const CATALOG = 'catalog/catalog.json';

/** The tools and connectors of a catalog that a Worker or person may use. */
function enabledTargets({ mcp, connectors }: ResourceCatalogDocument): CatalogTargetRef[] {
  return [
    ...mcp.bindings
      .filter((binding) => binding.enabled || binding.personActions !== undefined)
      .map(({ entryId }) => ({ targetKind: 'mcp' as const, targetId: entryId })),
    ...(connectors?.entries ?? [])
      .filter(({ binding }) => binding?.enabled)
      .map(({ id }) => ({ targetKind: 'connector' as const, targetId: id })),
  ];
}

/** Switches a connector binding off. Its next revision says that it changed. */
const switchedOff = <T extends { readonly enabled: boolean; readonly revision: number }>(
  binding: T
): T =>
  binding.enabled ? { ...binding, enabled: false, revision: binding.revision + 1 } : binding;

/** Switches an MCP binding off and removes personActions so re-enabling for Workers never silently reopens tools to people. */
const switchedOffMcp = (
  binding: ResourceCatalogDocument['mcp']['bindings'][number]
): ResourceCatalogDocument['mcp']['bindings'][number] => {
  if (!binding.enabled && binding.personActions === undefined) return binding;
  const { personActions: _cleared, ...rest } = binding;
  return { ...rest, enabled: false, revision: binding.revision + 1 };
};

/**
 * Switches off every tool and connector that the backup had on. Somebody may have taken one away
 * since, so a person authorizes each again. The catalog changes as with any other command: an
 * admission, the next revision, and a completion that continues the history of each target.
 */
function disableTools({ copy, now, restoredBy }: WorkspaceRestore): void {
  const { tx, workspaceId } = copy;
  const owner = { kind: 'workspace' as const, workspaceId };
  const path = join(copy.root, ...CATALOG.split('/'));
  const current = readResourceCatalogAt(path, owner);
  const targets = enabledTargets(current);
  if (targets.length === 0) return;
  const { previousCompletionByTargetKey } = prepareTargetsAt(tx, path, {
    owner,
    targets,
    check: 'restore-deactivation',
  });
  const audit = {
    workspaceId,
    actor: { kind: 'user' as const, id: restoredBy.userId },
    requestId: restoredBy.requestId,
    category: 'command' as const,
    resource: `workspace:${workspaceId}`,
    resourceRevision: current.revision + 1,
    outcome: 'succeeded' as const,
    now: new Date(now),
  };
  const admission = prepareAuditEvent({
    ...audit,
    action: 'workspace.restore.supply-deactivate.admit',
    summary: 'The restore switches off the tools and connectors of the backup.',
  });
  appendAuditEvent(tx, admission);
  const published = publishResourceCatalogAt(path, {
    owner,
    expectedRevision: current.revision,
    catalog: {
      ...current,
      mcp: { ...current.mcp, bindings: current.mcp.bindings.map(switchedOffMcp) },
      ...(current.connectors
        ? {
            connectors: {
              ...current.connectors,
              entries: current.connectors.entries.map((entry) => ({
                ...entry,
                binding: entry.binding && switchedOff(entry.binding),
              })),
            },
          }
        : {}),
    },
    publicationAudit: { admissionAuditEventId: admission.id, targets },
  });
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      ...audit,
      action: 'workspace.restore.supply-deactivate',
      supplyPublication: buildSupplyPublicationEvidence({
        owner,
        admissionAuditEventId: admission.id,
        expectedInputHash: sha256CanonicalJson({ workspaceId, restoredBy, targets }),
        baseRevision: current.revision,
        publishedCatalog: published,
        targets,
        previousCompletionByTargetKey,
        check: 'restore-deactivation',
      }),
      summary: 'The restore switched off the tools and connectors of the backup.',
    })
  );
}

/** The tools, Skills, plugins and connectors that a Workspace offers, and who switched them on. */
const catalog: WorkspaceRecords = {
  name: 'catalog',
  tables: [],
  paths: ['catalog'],
  restore: disableTools,
  verify: (copy) => {
    const owner = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
    const root = join(copy.root, 'catalog');
    const document = readResourceCatalogAt(join(root, 'catalog.json'), owner);
    if (copy.restored && enabledTargets(document).length > 0)
      throw new Error('A tool or connector of the backup is still on.');
    for (const version of document.skills.versions)
      if (version.contentState === 'retained') verifySkillSnapshotAt(root, version);
    for (const { entryId, digest } of document.plugins.versions) {
      if (!digest) continue;
      const directory = join(root, 'plugin-snapshots', entryId, digest.slice('sha256:'.length));
      if (digestOpenKitTree(directory, PLUGIN_LIMITS).digest !== digest)
        throw new Error('A plugin does not hold the files of its record.');
    }
    assertCatalogTargetsConfirmed(copy.tx, {
      owner,
      catalog: document,
      catalogExists: copy.files.has(CATALOG),
      check: 'workspace-copy',
    });
  },
  exports: {
    written: ['catalog'],
    write: async (copy, out) => {
      const owner = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
      const { catalog: portable, payloads } = projectCatalogExport(
        join(copy.root, 'catalog'),
        owner
      );
      await out.json(AGENT_RESOURCE_CATALOG_EXPORT_PATH, portable);
      for (const { path, payload } of payloads) await out.json(path, payload);
      out.requires(WORKSPACE_EXPORT_CATALOG_FEATURE);
    },
  },
};

const PLUGIN_LIMITS = { maxBytes: 64 * 1024 * 1024, maxEntries: 4096 } as const;

export const supplyCopy: readonly WorkspaceRecords[] = [catalog];
