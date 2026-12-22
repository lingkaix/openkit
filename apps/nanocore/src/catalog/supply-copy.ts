import { join } from 'node:path';
import { digestOpenKitTree } from '@openkit/config-schema';
import {
  type ResolvedAgentSetupRow,
  resolvedAgentSetupFromRow,
} from '../agents/setup-ledger-records.js';
import type { WorkspaceRecords } from '../storage/workspace-copy.js';
import { readResourceCatalogAt, verifySkillSnapshotAt } from './resource-catalog.js';
import { assertCatalogTargetsConfirmed } from './supply-publication-proof.js';

const CATALOG = 'catalog/catalog.json';

/** The tools, Skills, plugins and connectors that a Workspace offers, and who switched them on. */
const catalog: WorkspaceRecords = {
  name: 'catalog',
  tables: ['resolved_agent_setups'],
  paths: ['catalog'],
  verify: (copy) => {
    const owner = { kind: 'workspace' as const, workspaceId: copy.workspaceId };
    const root = join(copy.root, 'catalog');
    const document = readResourceCatalogAt(join(root, 'catalog.json'), owner);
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
    for (const row of copy.rows<ResolvedAgentSetupRow>(
      'resolved_agent_setups',
      '*, schema_version AS schemaVersion'
    ))
      resolvedAgentSetupFromRow(row);
  },
};

const PLUGIN_LIMITS = { maxBytes: 64 * 1024 * 1024, maxEntries: 4096 } as const;

export const supplyCopy: readonly WorkspaceRecords[] = [catalog];
