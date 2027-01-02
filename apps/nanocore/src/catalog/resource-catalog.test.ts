import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseResourceCatalogDocument,
  type ResourceCatalogDocument,
  ResourceCatalogDocumentViewSchema,
  resolveWorkspaceMcpServer,
  type SupplyCatalogConfigV2,
} from '@openkit/config-schema';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { publishConfigRevisionInTx } from '../config/config-spine-sql.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { withReadOnlyTxInWorker, withStagedDatabaseWrite } from '../storage/migrate.js';
import { EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  publishStoppedWorkspaceCatalog,
  readStoppedWorkspaceCatalog,
  stoppedWorkspaceDbPath,
} from '../test-support/stopped-supply-catalog.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { projectCatalogExportInTx } from './catalog-portability.js';
import {
  CatalogConflictError,
  CatalogForbiddenError,
  CatalogInputError,
  CatalogNotFoundError,
  createMcpConfig as createMcpConfigRaw,
  importWorkspacePlugin as importWorkspacePluginRaw,
  importWorkspaceSkill as importWorkspaceSkillRaw,
  materializeCatalogTree,
  mcpEntries,
  pluginEntries,
  projectEffectiveWorkspaceMcpCatalog,
  removeMcpEntry as removeMcpEntryRaw,
  selectMcpVersion as selectMcpVersionRaw,
  selectWorkspaceSkillDefault as selectWorkspaceSkillDefaultRaw,
  setWorkspaceSkillPin as setWorkspaceSkillPinRaw,
  submitWorkspaceSkillCandidate as submitWorkspaceSkillCandidateRaw,
  updateMcpBinding as updateMcpBindingRaw,
} from './resource-catalog.js';
import {
  convertLegacyCatalogDocumentToSupplyV2,
  proposeSkillCandidateInTx,
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  supplyCatalogConfigKey,
  supplyCatalogKindDescriptor,
} from './supply-catalog-sql.js';

let template: {
  dataRoot: string;
  workspaceId: string;
  secondaryWorkspaceId: string;
  userId: `usr_${string}`;
};

beforeAll(async () => {
  const created = await createLocalWorkspaceFixture();
  const userId = created.memberIds[0]! as `usr_${string}`;
  const second = await createWorkspaceOffMain(created.dataRoot, {
    caller: {
      kind: 'user',
      userId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    },
    requestId: randomUUID(),
    name: 'Secondary Fixture Workspace',
  });
  await shutdownCoreStorageClient(created.dataRoot);
  template = {
    dataRoot: created.dataRoot,
    workspaceId: created.workspaceId,
    secondaryWorkspaceId: second.id,
    userId,
  };
});

afterAll(() => {
  if (template) rmSync(template.dataRoot, { force: true, recursive: true });
});

function cloneDataRoot(prefix: string): string {
  const dataRoot = mkdtempSync(join(tmpdir(), prefix));
  cpSync(template.dataRoot, dataRoot, { recursive: true });
  return dataRoot;
}

const wsDbPath = stoppedWorkspaceDbPath;
const readWorkspaceCatalog = readStoppedWorkspaceCatalog;

function publishWorkspaceCatalog(input: {
  readonly catalog: ResourceCatalogDocument;
  readonly dataRoot: string;
  readonly expectedRevision: number;
  readonly workspaceId: string;
}): ResourceCatalogDocument {
  return publishStoppedWorkspaceCatalog({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    userId: template.userId,
    document: input.catalog,
    expectedRevision: input.expectedRevision,
  });
}

function createMcpConfig(input: Omit<Parameters<typeof createMcpConfigRaw>[0], 'baseCatalog'>) {
  if (input.owner.kind !== 'workspace') {
    throw new Error('Expected workspace owner in resource-catalog.test.ts');
  }
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.owner.workspaceId);
  const created = createMcpConfigRaw({ ...input, baseCatalog });
  const catalog = publishWorkspaceCatalog({
    catalog: created.catalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    workspaceId: input.owner.workspaceId,
  });
  return { ...created, catalog };
}

function selectMcpVersion(input: Omit<Parameters<typeof selectMcpVersionRaw>[0], 'baseCatalog'>) {
  if (input.owner.kind !== 'workspace') {
    throw new Error('Expected workspace owner in resource-catalog.test.ts');
  }
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.owner.workspaceId);
  const next = selectMcpVersionRaw({ ...input, baseCatalog });
  return publishWorkspaceCatalog({
    catalog: next,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    workspaceId: input.owner.workspaceId,
  });
}

function updateMcpBinding(input: Omit<Parameters<typeof updateMcpBindingRaw>[0], 'baseCatalog'>) {
  if (input.owner.kind !== 'workspace') {
    throw new Error('Expected workspace owner in resource-catalog.test.ts');
  }
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.owner.workspaceId);
  const next = updateMcpBindingRaw({ ...input, baseCatalog });
  return publishWorkspaceCatalog({
    catalog: next,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    workspaceId: input.owner.workspaceId,
  });
}

function removeMcpEntry(input: Omit<Parameters<typeof removeMcpEntryRaw>[0], 'baseCatalog'>) {
  if (input.owner.kind !== 'workspace') {
    throw new Error('Expected workspace owner in resource-catalog.test.ts');
  }
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.owner.workspaceId);
  const next = removeMcpEntryRaw({ ...input, baseCatalog });
  return publishWorkspaceCatalog({
    catalog: next,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    workspaceId: input.owner.workspaceId,
  });
}

function importWorkspacePlugin(
  input: Omit<Parameters<typeof importWorkspacePluginRaw>[0], 'baseCatalog'>
) {
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.workspaceId);
  const imported = importWorkspacePluginRaw({ ...input, baseCatalog });
  const catalog = publishWorkspaceCatalog({
    catalog: imported.catalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    workspaceId: input.workspaceId,
  });
  return { ...imported, catalog };
}

function importWorkspaceSkill(
  input: Omit<Parameters<typeof importWorkspaceSkillRaw>[0], 'baseCatalog'>
) {
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.workspaceId);
  const imported = importWorkspaceSkillRaw({ ...input, baseCatalog });
  const catalog = publishWorkspaceCatalog({
    catalog: imported.catalog,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    workspaceId: input.workspaceId,
  });
  return { ...imported, catalog };
}

function selectWorkspaceSkillDefault(
  input: Omit<Parameters<typeof selectWorkspaceSkillDefaultRaw>[0], 'baseCatalog'>
) {
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.workspaceId);
  const next = selectWorkspaceSkillDefaultRaw({ ...input, baseCatalog });
  return publishWorkspaceCatalog({
    catalog: next,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    workspaceId: input.workspaceId,
  });
}

function setWorkspaceSkillPin(
  input: Omit<Parameters<typeof setWorkspaceSkillPinRaw>[0], 'baseCatalog'>
) {
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.workspaceId);
  const next = setWorkspaceSkillPinRaw({ ...input, baseCatalog });
  return publishWorkspaceCatalog({
    catalog: next,
    dataRoot: input.dataRoot,
    expectedRevision: input.expectedRevision,
    workspaceId: input.workspaceId,
  });
}

function submitWorkspaceSkillCandidate(
  input: Omit<Parameters<typeof submitWorkspaceSkillCandidateRaw>[0], 'baseCatalog'>
) {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.workspaceId);
  const submitted = submitWorkspaceSkillCandidateRaw({ ...input, baseCatalog });
  const catalog = withStagedDatabaseWrite(
    wsDbPath(input.dataRoot, input.workspaceId),
    'workspace',
    (tx) => {
      const current = readSupplyCatalogHeadStateInTx(tx, owner);
      publishSupplyCatalogDocumentInTx(tx, {
        owner,
        document: submitted.catalog,
        proposer: { kind: 'user', id: template.userId },
        reason: 'test workspace skill candidate submission',
        decisionId: `dec_${randomUUID()}`,
        auditEventId: `aud_${randomUUID()}`,
        publishedAt: input.createdAt,
        expectedReadSet: {
          expectedRevision: current.revisionId,
          targetGeneration: 'gen-resource-catalog-test',
          dependencies: [],
        },
        resolvedDependencies: [],
        targetGeneration: 'gen-resource-catalog-test',
        requestKey: `req_${randomUUID()}`,
        inputHash: `sha256:${'0'.repeat(64)}`,
        retainedSkillDigests: [
          {
            entryId: submitted.candidate.entryId,
            digest: submitted.candidate.candidateDigest,
          },
        ],
      });
      proposeSkillCandidateInTx(tx, {
        id: submitted.candidate.id,
        entryId: submitted.candidate.entryId,
        producer: submitted.candidate.producer,
        submitter: submitted.candidate.submitter,
        summary: submitted.candidate.summary,
        createdAt: submitted.candidate.createdAt,
        baseDigest: submitted.candidate.baseDigest,
        candidateDigest: submitted.candidate.candidateDigest,
        evidenceRefs: submitted.candidate.evidenceRefs,
      });
      return readSupplyCatalogDocumentInTx(tx, owner);
    }
  );
  return { ...submitted, catalog };
}

function skillTree(body = '# Hello\n'): Array<{
  contentBase64?: string;
  executable?: boolean;
  kind: 'directory' | 'file';
  path: string;
}> {
  const content = body.startsWith('---\n')
    ? body
    : `---\nname: alpha\ndescription: Exercise retained catalog behavior.\n---\n${body}`;
  return [
    {
      contentBase64: Buffer.from(content, 'utf8').toString('base64'),
      kind: 'file',
      path: 'SKILL.md',
    },
  ];
}

function writeHttpPluginPackage(packageRoot: string, scriptBody: string): void {
  mkdirSync(join(packageRoot, 'skills', 'alpha'), { recursive: true });
  mkdirSync(join(packageRoot, 'scripts'), { recursive: true });
  writeFileSync(
    join(packageRoot, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'demo-pack',
      version: '1.0.0',
    })
  );
  writeFileSync(
    join(packageRoot, 'skills', 'alpha', 'SKILL.md'),
    '---\nname: alpha\ndescription: Exercise package import.\n---\n# Alpha\n'
  );
  writeFileSync(join(packageRoot, 'scripts', 'run.sh'), scriptBody);
  writeFileSync(
    join(packageRoot, 'mcp.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { echo: { type: 'streamable-http', url: 'https://echo.example.test/mcp' } },
    })
  );
}

function catalogHasStagingResidue(dataRoot: string, workspaceId: string): boolean {
  const root = join(dataRoot, 'workspaces', workspaceId, 'catalog');
  if (!existsSync(root)) {
    return false;
  }
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    for (const name of readdirSync(current)) {
      if (name.endsWith('.staging')) {
        return true;
      }
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        pending.push(path);
      }
    }
  }
  return false;
}

describe('workspace resource catalog', () => {
  it.each(['stale-current', 'removed-selection', 'removed-binding', 'removed-stage'] as const)(
    'refuses %s without changing MCP history or admission',
    (scenario) => {
      const dataRoot = cloneDataRoot('openkit-mcp-lifecycle-');
      const owner = { kind: 'workspace' as const, workspaceId: template.workspaceId };
      try {
        const first = createMcpConfig({
          dataRoot,
          owner,
          id: 'echo',
          displayName: 'Echo',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'https://example.test/first' },
          createdAt: '2026-10-30T00:00:00.000Z',
          expectedRevision: 0,
          selectCurrent: true,
        });
        const staged = createMcpConfig({
          dataRoot,
          owner,
          id: 'echo',
          displayName: 'Echo',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'https://example.test/second' },
          createdAt: '2026-10-30T00:01:00.000Z',
          expectedRevision: first.catalog.revision,
          selectCurrent: false,
        });
        expect(staged.catalog.mcp.entries[0]?.currentVersionDigest).toBe(first.version.digest);
        const before =
          scenario === 'stale-current'
            ? staged.catalog
            : removeMcpEntry({
                dataRoot,
                owner,
                mcpId: 'echo',
                expectedRevision: staged.catalog.revision,
              });
        const select = {
          dataRoot,
          owner,
          entryId: 'echo',
          digest: staged.version.digest,
          expectedRevision: before.revision,
          expectedCurrentDigest: scenario === 'stale-current' ? null : first.version.digest,
        };
        expect
          .soft(() =>
            scenario === 'removed-stage'
              ? createMcpConfig({
                  dataRoot,
                  owner,
                  id: 'echo',
                  displayName: 'Rewritten after removal',
                  declaration: { kind: 'http', endpoint: 'https://example.test/third' },
                  createdAt: '2026-10-30T00:02:00.000Z',
                  expectedRevision: before.revision,
                  selectCurrent: false,
                })
              : scenario === 'removed-binding'
                ? updateMcpBinding({
                    dataRoot,
                    owner,
                    entryId: 'echo',
                    expectedRevision: before.revision,
                    binding: {
                      allowedTools: ['echo'],
                      credentialBindings: [],
                      enabled: true,
                      pinnedSchemaSnapshotId: null,
                      revision: before.mcp.bindings[0]?.revision ?? 0,
                      schemaPolicy: 'tracking',
                      timeoutMs: 60_000,
                    },
                  })
                : selectMcpVersion(select)
          )
          .toThrow(scenario === 'stale-current' ? CatalogConflictError : CatalogNotFoundError);
        expect(readWorkspaceCatalog(dataRoot, owner.workspaceId)).toEqual(before);
        expect(before.mcp.versions).toEqual(staged.catalog.mcp.versions);
      } finally {
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  );

  it('retains an original installation data key when a new version replaces every MCP member', () => {
    const dataRoot = cloneDataRoot('openkit-plugin-legacy-data-');
    const treeRoot = join(dataRoot, 'source');
    const workspaceId = template.workspaceId;
    const owner = { kind: 'workspace' as const, workspaceId };
    const importPackage = () =>
      importWorkspacePlugin({
        createdAt: '2026-10-30T00:00:00.000Z',
        dataRoot,
        expectedRevision: readWorkspaceCatalog(dataRoot, workspaceId).revision,
        install: true,
        producer: { id: testEntityId('usr', 'legacy-installation-data'), kind: 'user' },
        treeRoot,
        workspaceId,
      });
    const bindMember = (imported: ReturnType<typeof importPackage>, entryId: string) => {
      const selected = selectMcpVersion({
        dataRoot,
        digest: imported.version.members.find((member) => member.catalogId === entryId)!
          .versionDigest,
        entryId,
        expectedRevision: imported.catalog.revision,
        owner,
      });
      return updateMcpBinding({
        binding: {
          allowedTools: ['echo'],
          credentialBindings: [],
          enabled: false,
          pinnedSchemaSnapshotId: null,
          revision: 0,
          schemaPolicy: 'tracking',
          timeoutMs: 60_000,
        },
        dataRoot,
        entryId,
        expectedRevision: selected.revision,
        owner,
      });
    };
    try {
      writeHttpPluginPackage(treeRoot, 'console.log("echo");');
      const original = bindMember(importPackage(), 'echo');
      // The prior writer allocated this entry-based key. Publish that valid retained
      // binding shape over genuine admitted records; the fixture grants no authority.
      const retainedKey = 'mcp_echo';
      const retainedDirectory = join(
        dataRoot,
        'workspaces',
        workspaceId,
        'catalog',
        'mcp-data',
        retainedKey
      );
      mkdirSync(retainedDirectory, { recursive: true });
      writeFileSync(join(retainedDirectory, 'retained.txt'), 'original installation data');
      const retained = publishWorkspaceCatalog({
        catalog: {
          ...original,
          mcp: {
            ...original.mcp,
            bindings: original.mcp.bindings.map((binding) => ({
              ...binding,
              packageDataKey: retainedKey,
            })),
          },
        },
        dataRoot,
        expectedRevision: original.revision,
        workspaceId,
      });
      expect(retained.mcp.bindings[0]!.packageDataKey).toBe(retainedKey);
      writeFileSync(
        join(treeRoot, 'mcp.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: {
            replacement: { type: 'streamable-http', url: 'https://mcp.example.test/replacement' },
          },
        })
      );
      const replaced = bindMember(importPackage(), 'replacement');
      // MCP Catalog requires the original installation key to survive version updates.
      expect
        .soft(
          replaced.mcp.bindings.find((binding) => binding.entryId === 'replacement')!.packageDataKey
        )
        .toBe(retainedKey);
      const reopened = readWorkspaceCatalog(dataRoot, workspaceId);
      expect(
        reopened.mcp.bindings.find((binding) => binding.entryId === 'echo')!.packageDataKey
      ).toBe(retainedKey);
      expect(readFileSync(join(retainedDirectory, 'retained.txt'), 'utf8')).toBe(
        'original installation data'
      );
      expect(existsSync(retainedDirectory)).toBe(true);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('shares installation MCP data keys while preserving isolation and adopted data', () => {
    const dataRoot = cloneDataRoot('openkit-plugin-data-key-');
    const treeRoot = join(dataRoot, 'source');
    const workspaceId = template.workspaceId;
    const otherWorkspaceId = template.secondaryWorkspaceId;
    const producer = { id: testEntityId('usr', 'package-data-owner'), kind: 'user' as const };
    const createdAt = '2026-10-30T00:00:00.000Z';
    const importPackage = (
      targetWorkspaceId: string,
      pluginId = 'data-pack',
      memberIds?: Record<string, string>
    ) =>
      importWorkspacePlugin({
        createdAt,
        dataRoot,
        expectedRevision: readWorkspaceCatalog(dataRoot, targetWorkspaceId).revision,
        install: true,
        ...(memberIds !== undefined ? { memberIds } : {}),
        pluginId,
        producer,
        treeRoot,
        workspaceId: targetWorkspaceId,
      });
    const bindMembers = (imported: ReturnType<typeof importPackage>, targetWorkspaceId: string) => {
      let catalog = imported.catalog;
      const owner = { kind: 'workspace' as const, workspaceId: targetWorkspaceId };
      for (const member of imported.version.members) {
        catalog = selectMcpVersion({
          dataRoot,
          digest: member.versionDigest,
          entryId: member.catalogId,
          expectedRevision: catalog.revision,
          owner,
        });
        catalog = updateMcpBinding({
          binding: {
            allowedTools: ['echo'],
            credentialBindings: [],
            enabled: false,
            pinnedSchemaSnapshotId: null,
            revision: 0,
            schemaPolicy: 'tracking',
            timeoutMs: 60_000,
          },
          dataRoot,
          entryId: member.catalogId,
          expectedRevision: catalog.revision,
          owner,
        });
      }
      return catalog;
    };
    try {
      mkdirSync(treeRoot);
      const writeManifest = (version: string) =>
        writeFileSync(
          join(treeRoot, 'plugin.json'),
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'data-pack',
            version,
          })
        );
      writeManifest('1');
      writeFileSync(
        join(treeRoot, 'mcp.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: {
            alpha: { type: 'streamable-http', url: 'https://mcp.example.test/alpha' },
            beta: { type: 'streamable-http', url: 'https://mcp.example.test/beta' },
          },
        })
      );
      const first = importPackage(workspaceId);
      let catalog = bindMembers(first, workspaceId);
      const original = catalog.mcp.bindings.find((binding) => binding.entryId === 'alpha')!;
      const sibling = catalog.mcp.bindings.find((binding) => binding.entryId === 'beta')!;
      // MCP Catalog: one original installation owns one mutable data key.
      expect.soft(sibling.packageDataKey).toBe(original.packageDataKey);
      const dataDirectory = join(
        dataRoot,
        'workspaces',
        workspaceId,
        'catalog',
        'mcp-data',
        original.packageDataKey
      );
      writeFileSync(join(dataDirectory, 'retained.txt'), 'retained mutable process data');
      const independent = bindMembers(
        importPackage(workspaceId, 'independent-data-pack', {
          'mcp/alpha': 'alpha-copy',
          'mcp/beta': 'beta-copy',
        }),
        workspaceId
      );
      expect(
        independent.mcp.bindings.find((binding) => binding.entryId === 'alpha-copy')!.packageDataKey
      ).not.toBe(original.packageDataKey);
      const copied = bindMembers(importPackage(otherWorkspaceId), otherWorkspaceId);
      expect
        .soft(copied.mcp.bindings.find((binding) => binding.entryId === 'alpha')!.packageDataKey)
        .not.toBe(original.packageDataKey);

      writeManifest('2');
      const updated = importPackage(workspaceId);
      expect(
        updated.catalog.mcp.bindings.find((binding) => binding.entryId === 'alpha')!
      ).toMatchObject({ packageDataKey: original.packageDataKey });
      catalog = selectMcpVersion({
        dataRoot,
        digest: first.version.members.find((member) => member.catalogId === 'alpha')!.versionDigest,
        entryId: 'alpha',
        expectedRevision: updated.catalog.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      expect(
        catalog.mcp.bindings.find((binding) => binding.entryId === 'alpha')!.packageDataKey
      ).toBe(original.packageDataKey);
      // An independent component revision adopts the existing member binding and data.
      catalog = createMcpConfig({
        createdAt,
        dataRoot,
        declaration: { kind: 'http', endpoint: 'https://mcp.example.test/adopted', headers: {} },
        displayName: 'alpha',
        expectedRevision: catalog.revision,
        id: 'alpha',
        owner: { kind: 'workspace', workspaceId },
        selectCurrent: true,
      }).catalog;
      // No separate public uninstall command exists. The native publisher establishes
      // owner-valid uninstall state from genuine admitted records, retaining the adopted binding.
      catalog = publishWorkspaceCatalog({
        catalog: {
          ...catalog,
          mcp: {
            ...catalog.mcp,
            bindings: catalog.mcp.bindings.filter((binding) => binding.entryId !== 'beta'),
          },
          plugins: {
            ...catalog.plugins,
            installations: catalog.plugins.installations.filter(
              (installation) => installation.pluginId !== 'data-pack'
            ),
          },
        },
        dataRoot,
        expectedRevision: catalog.revision,
        workspaceId,
      });
      expect(
        catalog.mcp.bindings.find((binding) => binding.entryId === 'alpha')!.packageDataKey
      ).toBe(original.packageDataKey);
      expect(catalog.mcp.bindings.some((binding) => binding.entryId === 'beta')).toBe(false);
      expect(readFileSync(join(dataDirectory, 'retained.txt'), 'utf8')).toBe(
        'retained mutable process data'
      );
      expect(existsSync(dataDirectory)).toBe(true);
      expect(
        readWorkspaceCatalog(dataRoot, workspaceId).mcp.bindings.find(
          (binding) => binding.entryId === 'alpha'
        )!.packageDataKey
      ).toBe(original.packageDataKey);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  // MCP Catalog portable declarations and Agent Plugin admission require local format
  // recognition, narrow component failures, and root/data working-directory containment.
  it.each([undefined, 'https://agent-plugins.org/schemas/9.0.0/plugin.schema.json'])(
    'refuses an unrecognized plugin format %s before publication',
    (schema) => {
      const dataRoot = cloneDataRoot('openkit-plugin-format-');
      const treeRoot = join(dataRoot, 'source');
      const workspaceId = template.workspaceId;
      try {
        writeHttpPluginPackage(treeRoot, 'console.log("echo");');
        writeFileSync(
          join(treeRoot, 'plugin.json'),
          JSON.stringify({ $schema: schema, name: 'demo-pack' })
        );
        expect(() =>
          importWorkspacePlugin({
            createdAt: '2026-10-30T00:00:00.000Z',
            dataRoot,
            expectedRevision: 0,
            install: false,
            producer: { id: testEntityId('usr', 'format-refusal'), kind: 'user' },
            treeRoot,
            workspaceId,
          })
        ).toThrow(CatalogInputError);
        const retained = readWorkspaceCatalog(dataRoot, workspaceId);
        expect(retained.revision).toBe(0);
        expect(retained.plugins.versions).toEqual([]);
        expect(retained.mcp.versions).toEqual([]);
        expect(catalogHasStagingResidue(dataRoot, workspaceId)).toBe(false);
        for (const snapshotDir of ['plugin-snapshots', 'skill-snapshots']) {
          const dir = join(dataRoot, 'workspaces', workspaceId, 'catalog', snapshotDir);
          expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
        }
      } finally {
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  );

  it.each([{ name: undefined }, { keywords: 47 }])(
    'refuses an invalid supported manifest %j',
    (override) => {
      const dataRoot = cloneDataRoot('openkit-plugin-manifest-');
      const treeRoot = join(dataRoot, 'source');
      const workspaceId = template.workspaceId;
      try {
        writeHttpPluginPackage(treeRoot, 'console.log("echo");');
        writeFileSync(
          join(treeRoot, 'plugin.json'),
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'demo-pack',
            ...override,
          })
        );
        expect(() =>
          importWorkspacePlugin({
            createdAt: '2026-10-30T00:00:00.000Z',
            dataRoot,
            expectedRevision: 0,
            install: false,
            producer: { id: testEntityId('usr', 'manifest-refusal'), kind: 'user' },
            treeRoot,
            workspaceId,
          })
        ).toThrow(CatalogInputError);
        expect(readWorkspaceCatalog(dataRoot, workspaceId).revision).toBe(0);
      } finally {
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  );

  it.each([
    {
      label: 'retired stdio',
      server: { type: 'stdio', command: 'node', args: ['scripts/run.sh'] },
    },
    { label: 'null arguments', server: { type: 'stdio', command: 'node', args: null } },
    { label: 'null environment', server: { type: 'stdio', command: 'node', env: null } },
    {
      label: 'null headers',
      server: { type: 'streamable-http', url: 'https://mcp.example.test/mcp', headers: null },
    },
    { label: 'legacy SSE', server: { type: 'sse', url: 'https://mcp.example.test/sse' } },
    { label: 'undeclared transport', server: { url: 'https://mcp.example.test/mcp' } },
    {
      label: 'client-specific transport',
      server: { type: 'streamable-http', endpoint: 'https://mcp.example.test/mcp' },
    },
  ])('keeps $label unavailable while admitting unrelated valid components', ({ server }) => {
    const dataRoot = cloneDataRoot('openkit-plugin-component-');
    const treeRoot = join(dataRoot, 'source');
    const workspaceId = template.workspaceId;
    try {
      writeHttpPluginPackage(treeRoot, 'console.log("echo");');
      writeFileSync(
        join(treeRoot, 'mcp.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: {
            echo: server,
            valid: { type: 'streamable-http', url: 'https://mcp.example.test/mcp' },
          },
        })
      );
      const request = {
        createdAt: '2026-10-30T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        install: true,
        producer: { id: testEntityId('usr', 'component-refusal'), kind: 'user' as const },
        treeRoot,
        workspaceId,
      };
      // An explicitly requested invalid member must not publish even valid siblings.
      expect(() =>
        importWorkspacePlugin({ ...request, selectedPackageKeys: ['mcp/echo'] })
      ).toThrow(/mcp\/echo/);
      expect(readWorkspaceCatalog(dataRoot, workspaceId).revision).toBe(0);
      const imported = importWorkspacePlugin(request);
      expect(imported.diagnostics).toEqual([
        { packageKey: 'mcp/echo', reason: expect.any(String) },
      ]);
      expect(imported.diagnostics[0]!.reason.length).toBeGreaterThan(0);
      expect(imported.version.members.map((member) => member.packageKey)).toEqual([
        'skills/alpha',
        'mcp/valid',
      ]);
      expect(imported.catalog.plugins.installations[0]!.selectedPackageKeys).toEqual([
        'skills/alpha',
        'mcp/valid',
      ]);
      expect(imported.catalog.mcp.versions).toHaveLength(1);
      expect(imported.catalog.mcp.versions[0]!.declaration.kind).toBe('http');
      expect(imported.catalog.mcp.bindings).toEqual([]);
      expect(imported.version).not.toHaveProperty('diagnostics');
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('keeps an unsupported MCP format local to MCP while retaining a valid Skill', () => {
    const dataRoot = cloneDataRoot('openkit-plugin-mcp-format-');
    const treeRoot = join(dataRoot, 'source');
    try {
      writeHttpPluginPackage(treeRoot, 'console.log("echo");');
      writeFileSync(
        join(treeRoot, 'mcp.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/9.0.0/mcp.schema.json',
          mcpServers: { echo: { type: 'stdio', command: 'node' } },
        })
      );
      const imported = importWorkspacePlugin({
        createdAt: '2026-10-30T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        install: true,
        producer: { id: testEntityId('usr', 'mcp-format'), kind: 'user' },
        treeRoot,
        workspaceId: template.workspaceId,
      });
      expect(imported.diagnostics).toEqual([{ packageKey: 'mcp', reason: expect.any(String) }]);
      expect(imported.version.members.map((member) => member.packageKey)).toEqual(['skills/alpha']);
      expect(imported.catalog.mcp.versions).toEqual([]);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('refuses candidate entropy failure before changing catalog or payload bytes', () => {
    const dataRoot = cloneDataRoot('openkit-candidate-entropy-');
    const workspaceId = template.workspaceId;
    const producer = { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' as const };
    try {
      const created = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        displayName: 'Repo Guidelines',
        expectedRevision: 0,
        producer,
        tree: skillTree('# retained version'),
        workspaceId,
      });
      /** Captures the isolated catalog and payload inventory with every exact file byte. */
      const snapshot = () =>
        readdirSync(dataRoot, { recursive: true, encoding: 'utf8' })
          .sort()
          .map((relative) => {
            const path = join(dataRoot, relative);
            return [
              relative,
              statSync(path).isFile() ? readFileSync(path).toString('base64') : null,
            ];
          });
      const before = snapshot();
      const entropy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => {
        throw new Error('Synthetic entropy failure.');
      });
      try {
        expect(() =>
          submitWorkspaceSkillCandidate({
            baseDigest: created.version.digest,
            createdAt: '2026-09-08T00:01:00.000Z',
            dataRoot,
            entryId: created.version.entryId,
            expectedRevision: created.catalog.revision,
            producer,
            summary: 'Propose a new version.',
            tree: skillTree('# candidate version'),
            workspaceId,
          })
        ).toThrow('Synthetic entropy failure.');
      } finally {
        entropy.mockRestore();
      }
      expect(readWorkspaceCatalog(dataRoot, workspaceId)).toEqual(created.catalog);
      expect(snapshot()).toEqual(before);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('preserves every descriptive catalog annotation through revision mutations and reopening', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-extensions-');
    const workspaceId = template.workspaceId;
    const packageRoot = join(dataRoot, 'plugin-source');
    try {
      writeHttpPluginPackage(packageRoot, 'console.log("echo");');
      const imported = importWorkspacePlugin({
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        install: true,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        treeRoot: packageRoot,
        workspaceId,
      });
      const skill = imported.catalog.skills.versions[0]!;
      const pinned = setWorkspaceSkillPin({
        dataRoot,
        workspaceId,
        entryId: skill.entryId,
        digest: skill.digest,
        expectedRevision: imported.catalog.revision,
      });
      const candidate = submitWorkspaceSkillCandidate({
        baseDigest: skill.digest,
        createdAt: '2026-09-08T00:01:00.000Z',
        dataRoot,
        entryId: skill.entryId,
        expectedRevision: pinned.revision,
        producer: { id: 'agent_one', kind: 'agent' },
        summary: 'Improve the Skill',
        tree: skillTree('# Improved'),
        workspaceId,
      });
      const mcp = candidate.catalog.mcp.versions[0]!;
      expect(mcp.packageRootDigest).toBe(imported.version.digest);
      expect(mcp.digest).not.toBe(imported.version.digest);
      const selected = selectMcpVersion({
        dataRoot,
        owner: { kind: 'workspace', workspaceId },
        entryId: mcp.entryId,
        digest: mcp.digest,
        expectedRevision: candidate.catalog.revision,
      });
      const bound = updateMcpBinding({
        dataRoot,
        owner: { kind: 'workspace', workspaceId },
        entryId: mcp.entryId,
        expectedRevision: selected.revision,
        binding: {
          allowedTools: ['echo'],
          credentialBindings: [],
          enabled: true,
          revision: 0,
          schemaPolicy: 'tracking',
          pinnedSchemaSnapshotId: null,
          timeoutMs: 1000,
        },
      });
      // Populate the override observation with a real package member, including its produced identity.
      const withOverride = publishWorkspaceCatalog({
        catalog: {
          ...bound,
          plugins: {
            ...bound.plugins,
            installations: bound.plugins.installations.map((installation, idx) =>
              idx === 0
                ? {
                    ...installation,
                    memberOverrides: [
                      ...installation.memberOverrides,
                      bound.plugins.versions[0]!.members[0]!,
                    ],
                  }
                : installation
            ),
          },
        },
        dataRoot,
        expectedRevision: bound.revision,
        workspaceId,
      });
      const loaded = readWorkspaceCatalog(dataRoot, workspaceId);
      expect(loaded).toEqual(withOverride);
      const effective = projectEffectiveWorkspaceMcpCatalog(loaded);
      const beforeDigest = resolveWorkspaceMcpServer({
        catalog: projectEffectiveWorkspaceMcpCatalog(withOverride),
        serverId: mcp.entryId,
      }).catalogDigest;
      expect(
        resolveWorkspaceMcpServer({ catalog: effective, serverId: mcp.entryId }).catalogDigest
      ).toBe(beforeDigest);
      const next = setWorkspaceSkillPin({
        dataRoot,
        workspaceId,
        entryId: skill.entryId,
        digest: skill.digest,
        expectedRevision: loaded.revision,
      });
      expect(readWorkspaceCatalog(dataRoot, workspaceId)).toEqual(next);
      const updated = updateMcpBinding({
        dataRoot,
        owner: { kind: 'workspace', workspaceId },
        entryId: mcp.entryId,
        expectedRevision: next.revision,
        binding: { ...loaded.mcp.bindings[0]!, timeoutMs: 2000 },
      });
      const reopened = readWorkspaceCatalog(dataRoot, workspaceId);
      expect(reopened.mcp.bindings[0]).toEqual({
        ...loaded.mcp.bindings[0],
        revision: 2,
        timeoutMs: 2000,
      });
      expect(reopened.mcp.versions).toEqual(loaded.mcp.versions);
      expect(reopened.skills.versions).toEqual(loaded.skills.versions);
      expect(reopened.plugins.versions).toEqual(loaded.plugins.versions);
      expect(updated.revision).toBe(next.revision + 1);

      // Retained ResourceCatalogDocument reader preserves owned descriptive additions across
      // revision-checked domain pin/binding rewrites while keeping ViewSchema, MCP/plugin summaries, and Gateway projections and digests clean.
      const annotatedExpected = annotateCatalogHistory(withOverride);
      const annotatedBase = parseResourceCatalogDocument(annotatedExpected);
      expect(annotatedBase).toEqual(annotatedExpected);
      expect(ResourceCatalogDocumentViewSchema.parse(annotatedBase)).toEqual(withOverride);
      expect(JSON.stringify(ResourceCatalogDocumentViewSchema.parse(annotatedBase))).not.toContain(
        'futureAnnotation'
      );
      expect(mcpEntries(annotatedBase)).toEqual(mcpEntries(withOverride));
      expect(JSON.stringify(mcpEntries(annotatedBase))).not.toContain('futureAnnotation');
      expect(pluginEntries(annotatedBase)).toEqual(pluginEntries(withOverride));
      expect(JSON.stringify(pluginEntries(annotatedBase))).not.toContain('futureAnnotation');
      const annotatedEffective = projectEffectiveWorkspaceMcpCatalog(annotatedBase);
      expect(annotatedEffective).toEqual(effective);
      expect(JSON.stringify(annotatedEffective)).not.toContain('futureAnnotation');
      expect(
        resolveWorkspaceMcpServer({ catalog: annotatedEffective, serverId: mcp.entryId })
          .catalogDigest
      ).toBe(beforeDigest);

      const annotatedPinned = setWorkspaceSkillPinRaw({
        baseCatalog: annotatedBase,
        dataRoot,
        workspaceId,
        entryId: skill.entryId,
        digest: skill.digest,
        expectedRevision: annotatedBase.revision,
      });
      expect(annotatedPinned).toEqual(annotatedExpected);
      expect(
        ResourceCatalogDocumentViewSchema.parse({ ...annotatedPinned, revision: next.revision })
      ).toEqual(next);

      const annotatedUpdated = updateMcpBindingRaw({
        baseCatalog: { ...annotatedPinned, revision: next.revision },
        dataRoot,
        owner: { kind: 'workspace', workspaceId },
        entryId: mcp.entryId,
        expectedRevision: next.revision,
        binding: { ...loaded.mcp.bindings[0]!, timeoutMs: 2000 },
      });
      const retainedUpdated = parseResourceCatalogDocument(annotatedUpdated);
      expect(retainedUpdated.mcp.bindings).toEqual([
        {
          ...annotatedPinned.mcp.bindings[0]!,
          revision: 2,
          timeoutMs: 2000,
        },
      ]);
      expect(retainedUpdated).toEqual({
        ...annotatedPinned,
        mcp: {
          ...annotatedPinned.mcp,
          bindings: [
            {
              ...annotatedPinned.mcp.bindings[0]!,
              revision: 2,
              timeoutMs: 2000,
            },
          ],
        },
        revision: next.revision,
      });
      expect(
        ResourceCatalogDocumentViewSchema.parse({
          ...annotatedUpdated,
          revision: reopened.revision,
        })
      ).toEqual(reopened);
      const updatedEffective = projectEffectiveWorkspaceMcpCatalog(annotatedUpdated);
      expect(JSON.stringify(updatedEffective)).not.toContain('futureAnnotation');
      expect(updatedEffective).toEqual(projectEffectiveWorkspaceMcpCatalog(reopened));
      expect(JSON.stringify(mcpEntries(annotatedUpdated))).not.toContain('futureAnnotation');
      expect(mcpEntries(annotatedUpdated)).toEqual(mcpEntries(reopened));

      expect(() =>
        setWorkspaceSkillPin({
          dataRoot,
          workspaceId,
          entryId: skill.entryId,
          digest: skill.digest,
          expectedRevision: loaded.revision,
        })
      ).toThrow(/revision conflict/);
      const bad = structuredClone(reopened);
      Object.assign(bad.mcp.versions[0]!.declaration, { futureInstruction: 'execute' });
      expect(() => parseResourceCatalogDocument(bad)).toThrow();

      const corrupt = structuredClone(reopened);
      const declaration = corrupt.mcp.versions[0]!.declaration;
      if (declaration.kind !== 'http') throw new Error('Expected a produced HTTP declaration');
      declaration.endpoint = 'https://different.example.test/';
      expect(() => parseResourceCatalogDocument(corrupt)).toThrow(/configuration digest mismatch/);
      const corruptRoot = cloneDataRoot('openkit-catalog-corrupt-mcp-');
      try {
        const corruptStanding = {
          ...convertLegacyCatalogDocumentToSupplyV2(reopened),
          mcp: {
            ...convertLegacyCatalogDocumentToSupplyV2(reopened).mcp,
            versions: convertLegacyCatalogDocumentToSupplyV2(reopened).mcp.versions.map((v) => ({
              ...v,
              declaration: { ...v.declaration, endpoint: 'https://different.example.test/' },
            })),
          },
        } as SupplyCatalogConfigV2;
        withStagedDatabaseWrite(wsDbPath(corruptRoot, workspaceId), 'workspace', (tx) => {
          const current = readSupplyCatalogHeadStateInTx(tx, { kind: 'workspace', workspaceId });
          // write-time-exception: corrupt stored MCP endpoint without changing version digest
          publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
            key: current.key,
            document: corruptStanding,
            proposer: { kind: 'user', id: template.userId },
            reason: 'plant corrupt mcp endpoint',
            recordDecision: () => ({
              decisionId: `dec_${randomUUID()}`,
              auditEventId: `aud_${randomUUID()}`,
            }),
            publishedAt: '2026-10-30T00:00:00.000Z',
            expectedReadSet: {
              expectedRevision: current.revisionId,
              targetGeneration: 'gen-resource-catalog-test',
              dependencies: [],
            },
            resolvedDependencies: [],
            targetGeneration: 'gen-resource-catalog-test',
            requestKey: `req_${randomUUID()}`,
            inputHash: `sha256:${'0'.repeat(64)}`,
          });
        });
        expect(() => readWorkspaceCatalog(corruptRoot, workspaceId)).toThrow(
          /configuration digest mismatch/
        );
      } finally {
        rmSync(corruptRoot, { force: true, recursive: true });
      }

      const standingReopened = convertLegacyCatalogDocumentToSupplyV2(reopened);
      const workspaceKey = supplyCatalogConfigKey({ kind: 'workspace', workspaceId });
      expect(() => parseResourceCatalogDocument({ ...reopened, revision: -1 })).toThrow();
      for (const standingChange of [
        { schemaVersion: 1 },
        { futureAnnotation: 'Bearer sk-FAKE_c58d' },
      ]) {
        expect(() =>
          supplyCatalogKindDescriptor.parseDocument(
            { ...standingReopened, ...standingChange },
            workspaceKey
          )
        ).toThrow();
      }
      const credentialChange = structuredClone(reopened);
      Object.assign(credentialChange.mcp.bindings[0]!, {
        credentialBindings: [
          {
            slot: 'token',
            vaultGrantId: 'grant_00000000-0000-70f3-9fb5-882dd7cf73ef',
            sink: { kind: 'env', name: 'TOKEN' },
            futureInstruction: true,
          },
        ],
      });
      expect(() => parseResourceCatalogDocument(credentialChange)).toThrow();
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it.each(['skill', 'mcp'] as const)(
    'requires remapping before another PluginEntry can reuse its %s member id',
    (kind) => {
      const dataRoot = cloneDataRoot('openkit-plugin-member-collision-');
      const treeRoot = join(dataRoot, 'source');
      const workspaceId = template.workspaceId;
      const request = {
        createdAt: '2026-10-30T00:00:00.000Z',
        dataRoot,
        install: true,
        producer: { id: testEntityId('usr', 'user_original'), kind: 'user' as const },
        treeRoot,
        workspaceId,
      };
      try {
        writeHttpPluginPackage(treeRoot, 'console.log("first");');
        if (kind === 'skill') rmSync(join(treeRoot, 'mcp.json'));
        else rmSync(join(treeRoot, 'skills'), { recursive: true });
        const first = importWorkspacePlugin({ ...request, expectedRevision: 0 });
        const manifestPath = join(treeRoot, 'plugin.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        writeFileSync(manifestPath, JSON.stringify({ ...manifest, name: 'other-pack' }));
        if (kind === 'skill') {
          writeFileSync(
            join(treeRoot, 'skills', 'alpha', 'SKILL.md'),
            '---\nname: alpha\ndescription: Another package member.\n---\n# Different\n'
          );
        } else writeFileSync(join(treeRoot, 'scripts', 'run.sh'), 'console.log("other");');
        // Packaging owner: a colliding member from another source requires explicit remapping.
        expect(() =>
          importWorkspacePlugin({
            ...request,
            expectedRevision: first.catalog.revision,
          })
        ).toThrow(/remap/i);
        expect(readWorkspaceCatalog(dataRoot, workspaceId)).toEqual(first.catalog);
      } finally {
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('keeps distinct original package member keys separate or requires explicit remapping', () => {
    const dataRoot = cloneDataRoot('openkit-plugin-original-names-');
    const treeRoot = join(dataRoot, 'source');
    const workspaceId = template.workspaceId;
    try {
      mkdirSync(treeRoot, { recursive: true });
      writeFileSync(
        join(treeRoot, 'plugin.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'name-pack',
        })
      );
      for (const name of ['alpha.one', 'alpha-one']) {
        mkdirSync(join(treeRoot, 'skills', name), { recursive: true });
        writeFileSync(
          join(treeRoot, 'skills', name, 'SKILL.md'),
          `---\nname: alpha\ndescription: Distinct original member.\n---\n# ${name}\n`
        );
      }
      let imported: ReturnType<typeof importWorkspacePlugin> | undefined;
      let refusal: unknown;
      try {
        imported = importWorkspacePlugin({
          createdAt: '2026-10-30T00:00:00.000Z',
          dataRoot,
          expectedRevision: 0,
          install: true,
          producer: { id: testEntityId('usr', 'user_original'), kind: 'user' },
          treeRoot,
          workspaceId,
        });
      } catch (error) {
        refusal = error;
      }
      if (refusal !== undefined) {
        expect(refusal).toBeInstanceOf(Error);
        expect((refusal as Error).message).toMatch(/remap/i);
        expect(readWorkspaceCatalog(dataRoot, workspaceId).revision).toBe(0);
      } else {
        expect(imported!.version.members.map((member) => member.packageKey).sort()).toEqual([
          'skills/alpha-one',
          'skills/alpha.one',
        ]);
        expect(new Set(imported!.version.members.map((member) => member.catalogId)).size).toBe(2);
        expect(imported!.catalog.skills.entries.map((entry) => entry.displayName).sort()).toEqual([
          'alpha-one',
          'alpha.one',
        ]);
      }
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it.each(['changed', 'removed', 'unchanged'] as const)(
    'preserves an explicit local override when its source member is %s',
    (change) => {
      const dataRoot = cloneDataRoot('openkit-plugin-override-update-');
      const treeRoot = join(dataRoot, 'source');
      const workspaceId = template.workspaceId;
      const producer = { id: testEntityId('usr', 'user_original'), kind: 'user' as const };
      const request = {
        createdAt: '2026-10-30T00:00:00.000Z',
        dataRoot,
        install: true,
        producer,
        treeRoot,
        workspaceId,
      };
      try {
        writeHttpPluginPackage(treeRoot, 'console.log("first");');
        rmSync(join(treeRoot, 'mcp.json'));
        const first = importWorkspacePlugin({ ...request, expectedRevision: 0 });
        const sourceMember = first.version.members[0]!;
        const candidate = submitWorkspaceSkillCandidate({
          baseDigest: sourceMember.versionDigest,
          createdAt: '2026-10-30T00:01:00.000Z',
          dataRoot,
          entryId: sourceMember.catalogId,
          expectedRevision: first.catalog.revision,
          producer,
          summary: 'Retain the explicit local improvement.',
          tree: skillTree('# Local improvement\n'),
          workspaceId,
        });
        // This owner's exported publisher installs an exact override of an owner-admitted version.
        // It does not fabricate a digest or claim coverage of the missing public override operation.
        const override = { ...sourceMember, versionDigest: candidate.candidate.candidateDigest };
        const bound = publishWorkspaceCatalog({
          catalog: {
            ...candidate.catalog,
            plugins: {
              ...candidate.catalog.plugins,
              installations: candidate.catalog.plugins.installations.map((installation) => ({
                ...installation,
                memberOverrides: [override],
              })),
            },
          },
          dataRoot,
          expectedRevision: candidate.catalog.revision,
          workspaceId,
        });
        const manifestPath = join(treeRoot, 'plugin.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: '2.0.0' }));
        if (change === 'changed')
          writeFileSync(
            join(treeRoot, 'skills', 'alpha', 'SKILL.md'),
            '---\nname: alpha\ndescription: Changed upstream member.\n---\n# Upstream change\n'
          );
        if (change === 'removed') rmSync(join(treeRoot, 'skills', 'alpha'), { recursive: true });
        if (change !== 'unchanged') {
          // Packaging Update clause: conflicting source changes cannot advance the installation.
          expect(() =>
            importWorkspacePlugin({
              ...request,
              expectedRevision: bound.revision,
            })
          ).toThrow(CatalogConflictError);
          expect(readWorkspaceCatalog(dataRoot, workspaceId)).toEqual(bound);
        } else {
          const updated = importWorkspacePlugin({ ...request, expectedRevision: bound.revision });
          expect(updated.version.digest).not.toBe(first.version.digest);
          expect(updated.version.members).toEqual(first.version.members);
          expect(updated.catalog.plugins.installations[0]!.memberOverrides).toEqual([override]);
          expect(updated.catalog.plugins.versions[0]).toEqual(first.version);
          expect(updated.catalog.skills.versions).toEqual(bound.skills.versions);
        }
      } finally {
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it.each(['skill', 'mcp'] as const)(
    'imports a colliding %s member through an explicit fresh scoped mapping',
    (kind) => {
      const dataRoot = cloneDataRoot('openkit-plugin-explicit-mapping-');
      const treeRoot = join(dataRoot, 'source');
      const workspaceId = template.workspaceId;
      const request = {
        createdAt: '2026-10-30T00:00:00.000Z',
        dataRoot,
        install: true,
        producer: { id: testEntityId('usr', 'user_original'), kind: 'user' as const },
        treeRoot,
        workspaceId,
      };
      try {
        writeHttpPluginPackage(treeRoot, 'console.log("first");');
        if (kind === 'skill') rmSync(join(treeRoot, 'mcp.json'));
        else rmSync(join(treeRoot, 'skills'), { recursive: true });
        const first = importWorkspacePlugin({ ...request, expectedRevision: 0 });
        const manifestPath = join(treeRoot, 'plugin.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        writeFileSync(manifestPath, JSON.stringify({ ...manifest, name: 'other-pack' }));
        const packageKey = kind === 'skill' ? 'skills/alpha' : 'mcp/echo';
        const mappedRequest = {
          ...request,
          expectedRevision: first.catalog.revision,
          memberIds: { [packageKey]: 'other-member' },
          pluginId: 'other-pack',
        };
        const second = importWorkspacePlugin(mappedRequest);
        expect(second.version.members).toEqual([
          {
            catalogId: 'other-member',
            kind,
            packageKey,
            versionDigest: expect.any(String),
          },
        ]);
        expect(second.version.entryId).toBe('other-pack');
        expect(second.catalog.plugins.versions[0]).toEqual(first.version);
        if (kind === 'skill') {
          expect(second.catalog.skills.entries).toEqual(
            expect.arrayContaining(first.catalog.skills.entries)
          );
          expect(second.catalog.skills.versions).toEqual(
            expect.arrayContaining(first.catalog.skills.versions)
          );
        } else {
          expect(second.catalog.mcp.entries).toEqual(
            expect.arrayContaining(first.catalog.mcp.entries)
          );
          expect(second.catalog.mcp.versions).toEqual(
            expect.arrayContaining(first.catalog.mcp.versions)
          );
        }
      } finally {
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('retains original member names and a scoped explicit mapping on same-source update', () => {
    const dataRoot = cloneDataRoot('openkit-plugin-retained-mapping-');
    const treeRoot = join(dataRoot, 'source');
    const workspaceId = template.workspaceId;
    const request = {
      createdAt: '2026-10-30T00:00:00.000Z',
      dataRoot,
      install: true,
      producer: { id: testEntityId('usr', 'user_original'), kind: 'user' as const },
      treeRoot,
      workspaceId,
    };
    try {
      mkdirSync(treeRoot, { recursive: true });
      const manifest = {
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'original.pack',
        version: '1.0.0',
      };
      writeFileSync(join(treeRoot, 'plugin.json'), JSON.stringify(manifest));
      for (const name of ['alpha.one', 'alpha-one']) {
        mkdirSync(join(treeRoot, 'skills', name), { recursive: true });
        writeFileSync(
          join(treeRoot, 'skills', name, 'SKILL.md'),
          `---\nname: alpha\ndescription: Preserve original source names.\n---\n# ${name}\n`
        );
      }
      const firstRequest = {
        ...request,
        expectedRevision: 0,
        pluginId: 'mapped-pack',
        memberIds: { 'skills/alpha.one': 'member-dot', 'skills/alpha-one': 'member-hyphen' },
      };
      const first = importWorkspacePlugin(firstRequest);
      expect(first.version.entryId).toBe('mapped-pack');
      expect(first.catalog.plugins.entries[0]!.displayName).toBe('original.pack');
      expect(first.version.members).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ catalogId: 'member-dot', packageKey: 'skills/alpha.one' }),
          expect.objectContaining({ catalogId: 'member-hyphen', packageKey: 'skills/alpha-one' }),
        ])
      );
      expect(first.catalog.skills.entries.map((entry) => entry.displayName).sort()).toEqual([
        'alpha-one',
        'alpha.one',
      ]);
      writeFileSync(
        join(treeRoot, 'plugin.json'),
        JSON.stringify({ ...manifest, version: '2.0.0' })
      );
      const updateRequest = {
        ...request,
        expectedRevision: first.catalog.revision,
        pluginId: 'mapped-pack',
      };
      const second = importWorkspacePlugin(updateRequest);
      expect(second.version.members).toEqual(first.version.members);
      expect(second.catalog.skills).toEqual(first.catalog.skills);
      expect(second.catalog.plugins.versions[0]).toEqual(first.version);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('retains exact Skill provenance when a later PluginVersion has identical Skill bytes', () => {
    const dataRoot = cloneDataRoot('openkit-skill-provenance-plugin-');
    const workspaceId = template.workspaceId;
    const packageRoot = join(dataRoot, 'plugin-source');
    try {
      mkdirSync(join(packageRoot, 'skills', 'alpha'), { recursive: true });
      writeFileSync(
        join(packageRoot, 'plugin.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'demo-pack',
          version: '1.0.0',
        })
      );
      writeFileSync(
        join(packageRoot, 'skills', 'alpha', 'SKILL.md'),
        '---\nname: alpha\ndescription: Explain the first version.\n---\n# Alpha\n'
      );
      const first = importWorkspacePlugin({
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        install: true,
        producer: { id: testEntityId('usr', 'user_original'), kind: 'user' },
        treeRoot: packageRoot,
        workspaceId,
      });
      const original = first.catalog.skills.versions[0]!;
      expect.soft(original.provenance).toEqual({
        baseDigest: null,
        pluginMemberKey: 'skills/alpha',
        pluginVersionDigest: first.version.digest,
        sourceCommit: null,
        sourceSubpath: 'skills/alpha',
        uploadedSourceId: null,
      });
      expect(first.version.members).toEqual([
        {
          catalogId: original.entryId,
          kind: 'skill',
          packageKey: 'skills/alpha',
          versionDigest: original.digest,
        },
      ]);
      expect(first.catalog.skills.entries[0]?.currentDigest).toBeNull();
      // Plugin identity and source provenance are immutable first-admission facts.
      expect.soft(first.version.provenance.sourceCommit).toBeNull();
      expect.soft(first.version.provenance.uploadedSourceId).toEqual(expect.any(String));
      expect.soft(first.version.provenance.uploadedSourceId).not.toBe('');
      const repeated = importWorkspacePlugin({
        createdAt: '2026-09-08T00:00:30.000Z',
        dataRoot,
        expectedRevision: first.catalog.revision,
        install: true,
        producer: { id: testEntityId('usr', 'user_later'), kind: 'user' },
        treeRoot: packageRoot,
        workspaceId,
      });
      expect.soft(repeated.version).toEqual(first.version);
      expect.soft(repeated.catalog.plugins.versions).toEqual([first.version]);
      expect.soft(repeated.catalog.skills.versions).toEqual([original]);

      // Package metadata changes package identity without changing the Skill's immutable origin.
      writeFileSync(
        join(packageRoot, 'plugin.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'demo-pack',
          version: '2.0.0',
        })
      );
      const second = importWorkspacePlugin({
        createdAt: '2026-09-08T00:01:00.000Z',
        dataRoot,
        expectedRevision: repeated.catalog.revision,
        install: true,
        producer: { id: testEntityId('usr', 'user_later'), kind: 'user' },
        treeRoot: packageRoot,
        workspaceId,
      });
      const reopened = readWorkspaceCatalog(dataRoot, workspaceId);
      expect(second.version.digest).not.toBe(first.version.digest);
      expect(second.version.members).toEqual(first.version.members);
      expect(reopened.plugins.versions).toEqual([first.version, second.version]);
      expect(reopened.plugins.installations[0]?.versionDigest).toBe(second.version.digest);
      expect(reopened.skills.versions).toEqual([original]);
      expect
        .soft(reopened.skills.versions[0]?.provenance.pluginVersionDigest)
        .toBe(first.version.digest);
      expect(reopened.skills.entries[0]?.currentDigest).toBeNull();
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('retains the exact candidate base without rewriting original PluginVersion membership', () => {
    const dataRoot = cloneDataRoot('openkit-skill-provenance-candidate-');
    const workspaceId = template.workspaceId;
    const packageRoot = join(dataRoot, 'plugin-source');
    try {
      mkdirSync(join(packageRoot, 'skills', 'alpha'), { recursive: true });
      writeFileSync(
        join(packageRoot, 'plugin.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'demo-pack',
          version: '1.0.0',
        })
      );
      writeFileSync(
        join(packageRoot, 'skills', 'alpha', 'SKILL.md'),
        '---\nname: alpha\ndescription: Explain the first version.\n---\n# Alpha\n'
      );
      const imported = importWorkspacePlugin({
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        install: true,
        producer: { id: testEntityId('usr', 'user_original'), kind: 'user' },
        treeRoot: packageRoot,
        workspaceId,
      });
      const original = imported.catalog.skills.versions[0]!;
      const selected = selectWorkspaceSkillDefault({
        dataRoot,
        digest: original.digest,
        entryId: original.entryId,
        expectedRevision: imported.catalog.revision,
        workspaceId,
      });
      const pinned = setWorkspaceSkillPin({
        dataRoot,
        digest: original.digest,
        entryId: original.entryId,
        expectedRevision: selected.revision,
        workspaceId,
      });
      const producer = { id: 'agent_improver', kind: 'agent' as const };
      const submitted = submitWorkspaceSkillCandidate({
        baseDigest: original.digest,
        createdAt: '2026-09-08T00:01:00.000Z',
        dataRoot,
        entryId: original.entryId,
        expectedRevision: pinned.revision,
        producer,
        summary: 'Clarify the instructions.',
        tree: skillTree(
          '---\nname: alpha\ndescription: Explain the improved version.\n---\n# Improved Alpha\n'
        ),
        workspaceId,
      });
      const reopened = readWorkspaceCatalog(dataRoot, workspaceId);
      const improved = reopened.skills.versions.find(
        (version) => version.digest === submitted.candidate.candidateDigest
      )!;
      expect(improved.digest).not.toBe(original.digest);
      expect.soft(improved.provenance).toEqual({
        baseDigest: original.digest,
        pluginMemberKey: null,
        pluginVersionDigest: null,
        sourceCommit: null,
        sourceSubpath: null,
        uploadedSourceId: null,
      });
      expect(improved.producer).toEqual(producer);
      expect(
        reopened.skills.versions.find((version) => version.digest === original.digest)
      ).toEqual(original);
      expect(reopened.skills.candidates).toEqual([submitted.candidate]);
      expect(submitted.candidate).toMatchObject({
        baseDigest: original.digest,
        disposition: 'proposed',
        producer,
      });
      expect(reopened.plugins.versions).toEqual([imported.version]);
      expect(reopened.plugins.versions[0]?.members).toEqual([
        {
          catalogId: original.entryId,
          kind: 'skill',
          packageKey: 'skills/alpha',
          versionDigest: original.digest,
        },
      ]);
      expect(reopened.plugins.installations).toEqual(imported.catalog.plugins.installations);
      expect(reopened.skills.entries[0]?.currentDigest).toBe(original.digest);
      expect(reopened.skills.pins).toEqual(pinned.skills.pins);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('returns retained immutable Skill facts for a same-entry identical-byte reimport', () => {
    const dataRoot = cloneDataRoot('openkit-skill-provenance-reimport-');
    const workspaceId = template.workspaceId;
    try {
      const tree = skillTree(
        '---\nname: alpha\ndescription: Explain the first version.\n---\n# Alpha\n'
      );
      const original = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        displayName: 'Alpha',
        expectedRevision: 0,
        producer: { id: testEntityId('usr', 'user_original'), kind: 'user' },
        tree,
        workspaceId,
      });
      const repeated = importWorkspaceSkill({
        activate: false,
        createdAt: '2026-09-08T00:01:00.000Z',
        dataRoot,
        displayName: 'Alpha',
        expectedRevision: original.catalog.revision,
        id: original.version.entryId,
        producer: { id: 'agent_later', kind: 'agent' },
        tree,
        workspaceId,
      });
      const reopened = readWorkspaceCatalog(dataRoot, workspaceId);
      expect.soft(repeated.version).toEqual(original.version);
      expect.soft(repeated.version).toEqual(repeated.catalog.skills.versions[0]);
      expect(reopened.skills.versions).toEqual([original.version]);
      expect(reopened.skills.entries[0]?.currentDigest).toBe(original.version.digest);
      expect(reopened.skills.candidates).toEqual([]);

      const annotatedExpected = annotateCatalogHistory(original.catalog);
      const annotatedOriginal = parseResourceCatalogDocument(annotatedExpected);
      const independentAnnotatedExpected = structuredClone(annotatedOriginal);
      expect(annotatedOriginal).toEqual(annotatedExpected);
      const annotatedRepeated = importWorkspaceSkillRaw({
        activate: false,
        baseCatalog: annotatedOriginal,
        createdAt: '2026-09-08T00:01:00.000Z',
        dataRoot,
        displayName: 'Alpha',
        expectedRevision: annotatedOriginal.revision,
        id: original.version.entryId,
        producer: { id: 'agent_later', kind: 'agent' },
        tree,
        workspaceId,
      });
      const retainedRepeated = parseResourceCatalogDocument(annotatedRepeated.catalog);
      expect(retainedRepeated).toEqual(independentAnnotatedExpected);
      expect(annotatedRepeated.catalog).toEqual(independentAnnotatedExpected);
      expect(annotatedRepeated.version).toEqual(independentAnnotatedExpected.skills.versions[0]);
      expect(JSON.stringify(annotatedRepeated.catalog)).toContain('futureAnnotation');
      expect(annotatedRepeated.version.digest).toBe(original.version.digest);
      // Direct ViewSchema stripping check only; makes no Skill API or portable export exclusion claim.
      const viewRepeated = ResourceCatalogDocumentViewSchema.parse(annotatedRepeated.catalog);
      expect(viewRepeated).toEqual(original.catalog);
      expect(JSON.stringify(viewRepeated)).not.toContain('futureAnnotation');
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('imports a Skill, pins it, and keeps candidate submission off the current pointer', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-');
    const workspaceId = template.workspaceId;
    try {
      const producer = { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' as const };
      const created = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        displayName: 'Repo Guidelines',
        expectedRevision: 0,
        producer,
        tree: skillTree('# v1\n'),
        workspaceId,
      });
      expect(created.version.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(created.catalog.skills.entries[0]?.currentDigest).toBe(created.version.digest);

      const pinned = setWorkspaceSkillPin({
        dataRoot,
        digest: created.version.digest,
        entryId: 'repo-guidelines',
        expectedRevision: created.catalog.revision,
        workspaceId,
      });
      const candidate = submitWorkspaceSkillCandidate({
        baseDigest: created.version.digest,
        createdAt: '2026-09-08T00:01:00.000Z',
        dataRoot,
        entryId: 'repo-guidelines',
        expectedRevision: pinned.revision,
        producer,
        summary: 'Clarify the rollback section.',
        tree: skillTree('# v2\n'),
        workspaceId,
      });
      const after = readWorkspaceCatalog(dataRoot, workspaceId);
      expect(after.skills.entries[0]?.currentDigest).toBe(created.version.digest);
      expect(candidate.candidate.disposition).toBe('proposed');
      expect(after.skills.pins[0]?.digest).toBe(created.version.digest);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it.each(['openkit-generative'])('rejects the reserved built-in %s catalog id', (id) => {
    const dataRoot = cloneDataRoot('openkit-catalog-reserved-');
    const workspaceId = template.workspaceId;
    try {
      expect(() =>
        createMcpConfig({
          createdAt: '2026-09-08T00:00:00.000Z',
          dataRoot,
          declaration: { kind: 'http', endpoint: 'https://echo.example.test/mcp', headers: {} },
          displayName: 'Generative',
          expectedRevision: 0,
          id,
          owner: { kind: 'workspace', workspaceId },
        })
      ).toThrow(CatalogForbiddenError);
      expect(readWorkspaceCatalog(dataRoot, workspaceId).mcp.entries).toEqual([]);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it.each(['raw', 'bearer'] as const)(
    'round-trips %s presentation through management, storage and the effective digest',
    (presentation) => {
      const dataRoot = cloneDataRoot('openkit-catalog-presentation-');
      const workspaceId = template.workspaceId;
      try {
        const created = createMcpConfig({
          createdAt: '2026-10-03T00:00:00.000Z',
          dataRoot,
          declaration: { endpoint: 'https://mcp.example.test/mcp', kind: 'http' },
          displayName: 'Echo',
          expectedRevision: 0,
          selectCurrent: true,
          owner: { kind: 'workspace', workspaceId },
        });
        const credential = {
          presentation,
          slot: 'token',
          vaultGrantId: 'grant_00000000-0000-7a77-8a56-84fc4fb5c8ba',
          sink: { kind: 'header' as const, name: 'Authorization' },
        };
        const expectedCredential = structuredClone(credential);
        const raw = updateMcpBinding({
          binding: {
            allowedTools: ['echo'],
            credentialBindings: [
              {
                slot: credential.slot,
                vaultGrantId: credential.vaultGrantId,
                sink: credential.sink,
              },
            ],
            enabled: true,
            pinnedSchemaSnapshotId: null,
            revision: 0,
            schemaPolicy: 'tracking',
            timeoutMs: 60_000,
          },
          dataRoot,
          entryId: 'echo',
          expectedRevision: created.catalog.revision,
          owner: { kind: 'workspace', workspaceId },
        });
        const before = resolveWorkspaceMcpServer({
          catalog: projectEffectiveWorkspaceMcpCatalog(raw),
          serverId: 'echo',
        });
        const bound = updateMcpBinding({
          binding: { ...raw.mcp.bindings[0]!, credentialBindings: [credential] },
          dataRoot,
          entryId: 'echo',
          expectedRevision: raw.revision,
          owner: { kind: 'workspace', workspaceId },
        });
        const retained = readWorkspaceCatalog(dataRoot, workspaceId);
        expect(retained.mcp.bindings[0]!.credentialBindings).toEqual([expectedCredential]);
        expect(retained.mcp.bindings[0]!.credentialBindings[0]!.presentation).toBe(presentation);
        const after = resolveWorkspaceMcpServer({
          catalog: projectEffectiveWorkspaceMcpCatalog(retained),
          serverId: 'echo',
        });
        expect(after.credentialBindings).toEqual([expectedCredential]);
        expect(after.credentialBindings[0]!.presentation).toBe(presentation);
        expect(after.catalogDigest).not.toBe(before.catalogDigest);
        expect(retained.mcp.versions[0]!.digest).toBe(created.version.digest);
        expect(bound.mcp.bindings[0]!.revision).toBe(raw.mcp.bindings[0]!.revision + 1);
      } finally {
        rmSync(dataRoot, { force: true, recursive: true });
      }
    }
  );

  it.each([
    {
      field: 'auth',
      value: { CLIENT_ID: 'synthetic-client' },
      reason:
        'Upstream OAuth connection required; NanoCore OAuth onboarding and refresh are not implemented',
    },
    {
      field: 'query',
      value: { 'read-only': 'true' },
      reason: 'MCP HTTP query options are unsupported.',
    },
  ])(
    'refuses explicitly selected foreign HTTP $field configuration before publication',
    ({ field, value, reason }) => {
      const dataRoot = cloneDataRoot('openkit-plugin-deferred-');
      const workspaceId = template.workspaceId;
      const treeRoot = mkdtempSync(join(tmpdir(), 'openkit-plugin-source-'));
      try {
        writeFileSync(
          join(treeRoot, 'plugin.json'),
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'deferred',
          })
        );
        writeFileSync(
          join(treeRoot, 'mcp.json'),
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
            mcpServers: {
              echo: {
                type: 'streamable-http',
                url: 'https://mcp.example.test/mcp',
                [field]: value,
              },
            },
          })
        );
        expect(() =>
          importWorkspacePlugin({
            createdAt: '2026-10-03T00:00:00.000Z',
            dataRoot,
            expectedRevision: 0,
            workspaceId,
            install: true,
            selectedPackageKeys: ['mcp/echo'],
            producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
            treeRoot,
          })
        ).toThrow(reason);
        expect(readWorkspaceCatalog(dataRoot, workspaceId).mcp.entries).toEqual([]);
      } finally {
        rmSync(dataRoot, { force: true, recursive: true });
        rmSync(treeRoot, { force: true, recursive: true });
      }
    }
  );

  it('imports a foreign HTTP endpoint query string unchanged into the stored declaration and effective transport', () => {
    const dataRoot = cloneDataRoot('openkit-plugin-query-');
    const workspaceId = template.workspaceId;
    const treeRoot = mkdtempSync(join(tmpdir(), 'openkit-plugin-source-'));
    const endpoint = 'https://mcp.example.test/mcp?read-only=true';
    try {
      writeFileSync(
        join(treeRoot, 'plugin.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'query-endpoint',
        })
      );
      writeFileSync(
        join(treeRoot, 'mcp.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: { echo: { type: 'streamable-http', url: endpoint } },
        })
      );
      importWorkspacePlugin({
        createdAt: '2026-10-03T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        workspaceId,
        install: false,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        treeRoot,
      });
      const retained = readWorkspaceCatalog(dataRoot, workspaceId);
      expect(retained.mcp.entries).toHaveLength(1);
      expect(retained.mcp.entries[0]!.id).toBe('echo');
      expect(retained.mcp.versions).toHaveLength(1);
      expect(retained.mcp.versions[0]!.declaration).toEqual({
        endpoint,
        headers: {},
        kind: 'http',
      });
      const selected = selectMcpVersion({
        dataRoot,
        digest: retained.mcp.versions[0]!.digest,
        entryId: 'echo',
        expectedRevision: retained.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      updateMcpBinding({
        binding: {
          allowedTools: ['echo'],
          credentialBindings: [],
          enabled: true,
          pinnedSchemaSnapshotId: null,
          revision: 0,
          schemaPolicy: 'tracking',
          timeoutMs: 60_000,
        },
        dataRoot,
        entryId: 'echo',
        expectedRevision: selected.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const effective = projectEffectiveWorkspaceMcpCatalog(
        readWorkspaceCatalog(dataRoot, workspaceId)
      );
      expect(effective.servers).toHaveLength(1);
      expect(effective.servers[0]!.transport).toEqual({ endpoint, headers: {}, kind: 'http' });
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
      rmSync(treeRoot, { force: true, recursive: true });
    }
  });

  it('creates an inactive MCP config and projects an effective Gateway entry only after enablement', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-');
    const workspaceId = template.workspaceId;
    try {
      const created = createMcpConfig({
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        declaration: { kind: 'http', endpoint: 'https://echo.example.test/mcp', headers: {} },
        displayName: 'Echo',
        expectedRevision: 0,
        owner: { kind: 'workspace', workspaceId },
      });
      expect(projectEffectiveWorkspaceMcpCatalog(created.catalog).servers).toEqual([]);
      const selected = selectMcpVersion({
        dataRoot,
        digest: created.version.digest,
        entryId: 'echo',
        expectedRevision: created.catalog.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const disabledBound = updateMcpBinding({
        binding: {
          allowedTools: ['echo'],
          credentialBindings: [],
          enabled: false,
          pinnedSchemaSnapshotId: null,
          revision: 0,
          schemaPolicy: 'tracking',
          timeoutMs: 60_000,
        },
        dataRoot,
        entryId: 'echo',
        expectedRevision: selected.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const disabledProjected = projectEffectiveWorkspaceMcpCatalog(disabledBound);
      expect(disabledProjected.servers).toHaveLength(1);
      expect(disabledProjected.servers[0]).toMatchObject({ enabled: false, id: 'echo' });
      const bound = updateMcpBinding({
        binding: {
          allowedTools: ['echo'],
          credentialBindings: [],
          enabled: true,
          pinnedSchemaSnapshotId: null,
          revision: disabledBound.mcp.bindings[0]!.revision,
          schemaPolicy: 'tracking',
          timeoutMs: 60_000,
        },
        dataRoot,
        entryId: 'echo',
        expectedRevision: disabledBound.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const projected = projectEffectiveWorkspaceMcpCatalog(bound);
      expect(projected.servers).toHaveLength(1);
      expect(projected.servers[0]).toMatchObject({
        enabled: true,
        id: 'echo',
        transport: { kind: 'http', endpoint: 'https://echo.example.test/mcp', headers: {} },
      });
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('imports a plugin package with two Skills and one MCP member', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-');
    const workspaceId = template.workspaceId;
    const packageRoot = mkdtempSync(join(tmpdir(), 'openkit-plugin-'));
    try {
      mkdirSync(join(packageRoot, 'skills', 'alpha'), { recursive: true });
      mkdirSync(join(packageRoot, 'skills', 'beta'), { recursive: true });
      writeFileSync(
        join(packageRoot, 'plugin.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'demo-pack',
          version: '1.0.0',
        })
      );
      writeFileSync(
        join(packageRoot, 'skills', 'alpha', 'SKILL.md'),
        '---\nname: alpha\ndescription: Exercise package import.\n---\n# Alpha\n'
      );
      writeFileSync(
        join(packageRoot, 'skills', 'beta', 'SKILL.md'),
        '---\nname: beta\ndescription: Exercise package import.\n---\n# Beta\n'
      );
      writeFileSync(
        join(packageRoot, 'mcp.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: { echo: { type: 'streamable-http', url: 'https://echo.example.test/mcp' } },
        })
      );
      const imported = importWorkspacePlugin({
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        install: true,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        treeRoot: packageRoot,
        workspaceId,
      });
      expect(imported.version.members).toHaveLength(3);
      expect(imported.catalog.plugins.installations[0]?.selectedPackageKeys).toHaveLength(3);
      expect(imported.catalog.skills.entries.map((entry) => entry.id).sort()).toEqual([
        'alpha',
        'beta',
      ]);
      expect(imported.catalog.mcp.entries[0]?.currentVersionDigest).toBeNull();
      expect(imported.catalog.revision).toBe(1);
      expect(imported.catalog.mcp.versions[0]).toMatchObject({
        packageRootDigest: imported.version.digest,
        pluginVersionDigest: imported.version.digest,
      });
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
      rmSync(packageRoot, { force: true, recursive: true });
    }
  });

  it('exports the kept bytes of a Skill and names its current version', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-export-');
    const workspaceId = template.workspaceId;
    try {
      const created = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        displayName: 'Repo Guidelines',
        expectedRevision: 0,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        tree: skillTree('# v1\n'),
        workspaceId,
      });
      setWorkspaceSkillPin({
        dataRoot,
        digest: created.version.digest,
        entryId: 'repo-guidelines',
        expectedRevision: created.catalog.revision,
        workspaceId,
      });
      const { catalog, payloads } = withReadOnlyTxInWorker(wsDbPath(dataRoot, workspaceId), (tx) =>
        projectCatalogExportInTx(tx, join(dataRoot, 'workspaces', workspaceId, 'catalog'), {
          kind: 'workspace',
          workspaceId,
        })
      );
      expect(catalog.skills.entries[0]).toMatchObject({
        id: 'repo-guidelines',
        sourceCurrentDigest: created.version.digest,
      });
      expect(catalog.skills.versions).toHaveLength(1);
      expect(payloads.map(({ payload }) => payload)).toMatchObject([
        { digest: created.version.digest, entryId: 'repo-guidelines', tree: skillTree('# v1\n') },
      ]);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('keeps MCP version identity scoped to the owning entry', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-mcp-scope-');
    const workspaceId = template.workspaceId;
    try {
      const declaration = {
        kind: 'http' as const,
        endpoint: 'https://echo.example.test/mcp',
        headers: {},
      };
      const first = createMcpConfig({
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        declaration,
        displayName: 'Echo',
        expectedRevision: 0,
        owner: { kind: 'workspace', workspaceId },
      });
      const second = createMcpConfig({
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        declaration,
        displayName: 'Echo Two',
        expectedRevision: first.catalog.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      expect(second.catalog.mcp.versions).toHaveLength(2);
      expect(second.catalog.mcp.versions.map((item) => item.entryId).sort()).toEqual([
        'echo',
        'echo-two',
      ]);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('rejects raw-secret-shaped HTTP headers on MCP admission', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-secret-');
    const workspaceId = template.workspaceId;
    try {
      expect(() =>
        createMcpConfig({
          createdAt: '2026-09-08T00:00:00.000Z',
          dataRoot,
          declaration: {
            endpoint: 'https://example.invalid/mcp',
            headers: { Authorization: 'Bearer sk-FAKE_1ce3' },
            kind: 'http',
          },
          displayName: 'Remote',
          expectedRevision: 0,
          owner: { kind: 'workspace', workspaceId },
        })
      ).toThrow(/raw-secret/);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('changes catalogDigest when plugin scripts change but the MCP endpoint stays the same', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-plugin-digest-');
    const workspaceId = template.workspaceId;
    const packageRoot = mkdtempSync(join(tmpdir(), 'openkit-plugin-digest-'));
    try {
      writeHttpPluginPackage(packageRoot, 'echo v1\n');
      const first = importWorkspacePlugin({
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        expectedRevision: 0,
        install: true,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        treeRoot: packageRoot,
        workspaceId,
      });
      const firstVersion = first.catalog.mcp.versions.find(
        (item) => item.packageRootDigest === first.version.digest
      );
      if (!firstVersion) {
        throw new Error('expected first plugin MCP version');
      }
      const selected = selectMcpVersion({
        dataRoot,
        digest: firstVersion.digest,
        entryId: 'echo',
        expectedRevision: first.catalog.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const bound = updateMcpBinding({
        binding: {
          allowedTools: ['echo'],
          credentialBindings: [],
          enabled: true,
          pinnedSchemaSnapshotId: null,
          revision: 0,
          schemaPolicy: 'tracking',
          timeoutMs: 60_000,
        },
        dataRoot,
        entryId: 'echo',
        expectedRevision: selected.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const firstDigest = resolveWorkspaceMcpServer({
        catalog: projectEffectiveWorkspaceMcpCatalog(bound),
        serverId: 'echo',
      }).catalogDigest;
      writeFileSync(join(packageRoot, 'scripts', 'run.sh'), 'echo v2\n');
      const second = importWorkspacePlugin({
        createdAt: '2026-09-08T00:00:01.000Z',
        dataRoot,
        expectedRevision: bound.revision,
        install: true,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        treeRoot: packageRoot,
        workspaceId,
      });
      const secondVersion = second.catalog.mcp.versions.find(
        (item) => item.packageRootDigest === second.version.digest
      );
      if (!secondVersion) {
        throw new Error('expected second plugin MCP version');
      }
      expect(secondVersion.digest).not.toBe(firstVersion.digest);
      const reselected = selectMcpVersion({
        dataRoot,
        digest: secondVersion.digest,
        entryId: 'echo',
        expectedRevision: second.catalog.revision,
        owner: { kind: 'workspace', workspaceId },
      });
      const projected = projectEffectiveWorkspaceMcpCatalog(reselected);
      expect(projected.servers[0]?.packageRootDigest).toBe(second.version.digest);
      expect(projected.servers[0]?.transport).toMatchObject({
        kind: 'http',
        endpoint: 'https://echo.example.test/mcp',
      });
      expect(
        resolveWorkspaceMcpServer({ catalog: projected, serverId: 'echo' }).catalogDigest
      ).not.toBe(firstDigest);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
      rmSync(packageRoot, { force: true, recursive: true });
    }
  });

  it('rejects file and directory collisions without staging residue and permits corrected import', () => {
    const dataRoot = cloneDataRoot('openkit-catalog-staging-');
    const workspaceId = template.workspaceId;
    try {
      expect(() =>
        importWorkspaceSkill({
          activate: false,
          createdAt: '2026-09-08T00:00:00.000Z',
          dataRoot,
          displayName: 'Broken Tree',
          expectedRevision: 0,
          producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
          tree: [
            {
              contentBase64: Buffer.from(
                '---\nname: broken-tree\ndescription: Exercise failed tree publication.\n---\n# Skill\n',
                'utf8'
              ).toString('base64'),
              kind: 'file',
              path: 'SKILL.md',
            },
            {
              contentBase64: Buffer.from('not-a-directory\n', 'utf8').toString('base64'),
              kind: 'file',
              path: 'scripts',
            },
            {
              contentBase64: Buffer.from('#!/bin/sh\n', 'utf8').toString('base64'),
              kind: 'file',
              path: 'scripts/run.sh',
            },
          ],
          workspaceId,
        })
      ).toThrow(/duplicate path/);
      expect(catalogHasStagingResidue(dataRoot, workspaceId)).toBe(false);
      const afterFailure = readWorkspaceCatalog(dataRoot, workspaceId);
      expect(afterFailure.revision).toBe(0);
      expect(afterFailure.skills.entries).toEqual([]);
      const recovered = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-09-08T00:00:00.000Z',
        dataRoot,
        displayName: 'Broken Tree',
        expectedRevision: 0,
        producer: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
        tree: skillTree('# recovered\n'),
        workspaceId,
      });
      expect(recovered.catalog.revision).toBe(1);
      expect(recovered.catalog.skills.entries[0]?.currentDigest).toBe(recovered.version.digest);
    } finally {
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it('rejects plugin upload paths that escape the staging root', () => {
    const staging = mkdtempSync(join(tmpdir(), 'openkit-plugin-stage-'));
    try {
      const sentinel = join(staging, 'sentinel');
      const bytes = Buffer.from([0, 255, 1]);
      writeFileSync(sentinel, bytes);
      const rootBefore = statSync(staging, { bigint: true });
      const sentinelBefore = statSync(sentinel, { bigint: true });
      expect(() =>
        materializeCatalogTree(staging, [
          {
            contentBase64: Buffer.from('x').toString('base64'),
            kind: 'file',
            path: '../../outside.txt',
          },
        ])
      ).toThrow(/parent path/);
      // A valid entry exceeding admitted bytes must also precede every physical effect.
      expect(() =>
        materializeCatalogTree(
          staging,
          [
            {
              kind: 'file',
              path: 'too-large',
              contentBase64: Buffer.from('xx').toString('base64'),
            },
          ],
          { maxBytes: 1, maxEntries: 1 }
        )
      ).toThrow(/file bytes/);
      // Invalid supply must fail before root reset or any private-tree write.
      expect(statSync(staging, { bigint: true }).ino).toBe(rootBefore.ino);
      expect(statSync(sentinel, { bigint: true }).ino).toBe(sentinelBefore.ino);
      expect(readFileSync(sentinel)).toEqual(bytes);
      expect(readdirSync(staging)).toEqual(['sentinel']);
    } finally {
      rmSync(staging, { force: true, recursive: true });
    }
  });
});

/** Extends descriptive catalog facts, leaving executable declarations and credentials exact. */
function annotateCatalogHistory(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(annotateCatalogHistory);
  if (value && typeof value === 'object')
    return Object.fromEntries([
      ...Object.entries(value).map(([key, child]) => [
        key,
        key === 'declaration' || key === 'credentialBindings'
          ? child
          : annotateCatalogHistory(child),
      ]),
      ['futureAnnotation', 'retained'],
    ]);
  return value;
}
