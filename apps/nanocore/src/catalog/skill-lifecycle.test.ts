// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  digestOpenKitTree,
  hashOpenKitTreeEntries,
  type ResourceCatalogDocument,
} from '@openkit/config-schema';
import type { ActorRef } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { withStagedDatabaseWrite } from '../storage/migrate.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  publishStoppedWorkspaceCatalog,
  readStoppedWorkspaceCatalog,
  readStoppedWorkspaceCatalogHeadId,
  stoppedWorkspaceDbPath,
} from '../test-support/stopped-supply-catalog.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { projectCatalogExportFromDocument } from './catalog-portability.js';
import {
  CatalogConflictError,
  CatalogContentUnavailableError,
  CatalogForbiddenError,
  CatalogInputError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  CatalogRetentionError,
  decideWorkspaceSkillCandidate as decideWorkspaceSkillCandidateRaw,
  importWorkspaceSkill as importWorkspaceSkillRaw,
  purgeWorkspaceSkillVersionSync,
  removeWorkspaceSkill as removeWorkspaceSkillRaw,
  selectWorkspaceSkillDefault as selectWorkspaceSkillDefaultRaw,
  setWorkspaceSkillPin as setWorkspaceSkillPinRaw,
  skillSnapshotPath,
  submitWorkspaceSkillCandidate as submitWorkspaceSkillCandidateRaw,
  validateCatalogTree,
} from './resource-catalog.js';
import {
  diffWorkspaceSkillVersions as diffWorkspaceSkillVersionsRaw,
  readWorkspaceSkillContent as readWorkspaceSkillContentRaw,
  readWorkspaceSkillVersion as readWorkspaceSkillVersionRaw,
} from './skill-inspection.js';
import {
  markSkillPayloadPurgedInTx,
  promoteSkillCandidateInTx,
  proposeSkillCandidateInTx,
  publishSupplyCatalogDocumentInTx,
  readSkillCandidateInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  rejectSkillCandidateInTx,
  withdrawSkillCandidateInTx,
} from './supply-catalog-sql.js';

let template: { dataRoot: string; workspaceId: string; userId: `usr_${string}` };

beforeAll(async () => {
  const created = await createLocalWorkspaceFixture();
  await shutdownCoreStorageClient(created.dataRoot);
  template = {
    dataRoot: created.dataRoot,
    workspaceId: created.workspaceId,
    userId: created.memberIds[0]! as `usr_${string}`,
  };
});

afterAll(() => {
  if (template) rmSync(template.dataRoot, { recursive: true, force: true });
});

const wsDbPath = stoppedWorkspaceDbPath;
const readWorkspaceCatalog = readStoppedWorkspaceCatalog;
const readWorkspaceHeadId = readStoppedWorkspaceCatalogHeadId;
const publishWorkspaceCatalog = (
  dataRoot: string,
  workspaceId: string,
  document: ResourceCatalogDocument
) => publishStoppedWorkspaceCatalog({ dataRoot, workspaceId, userId: template.userId, document });

function importWorkspaceSkill(
  input: Omit<Parameters<typeof importWorkspaceSkillRaw>[0], 'baseCatalog'>
) {
  const imported = importWorkspaceSkillRaw({
    ...input,
    baseCatalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
  const catalog = publishWorkspaceCatalog(input.dataRoot, input.workspaceId, imported.catalog);
  return { ...imported, catalog };
}

function submitWorkspaceSkillCandidate(
  input: Omit<Parameters<typeof submitWorkspaceSkillCandidateRaw>[0], 'baseCatalog'>,
  options?: { readonly omitSubmitter?: boolean }
) {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const submitted = submitWorkspaceSkillCandidateRaw({
    ...input,
    baseCatalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
  const catalog = withStagedDatabaseWrite(
    wsDbPath(input.dataRoot, input.workspaceId),
    'workspace',
    (tx) => {
      const current = readSupplyCatalogHeadStateInTx(tx, owner);
      publishSupplyCatalogDocumentInTx(tx, {
        owner,
        document: submitted.catalog,
        proposer: { kind: 'user', id: template.userId },
        reason: 'test skill candidate submission',
        decisionId: `dec_${randomUUID()}`,
        auditEventId: `aud_${randomUUID()}`,
        publishedAt: input.createdAt,
        expectedReadSet: {
          expectedRevision: current.revisionId,
          targetGeneration: 'gen-skill-lifecycle',
          dependencies: [],
        },
        resolvedDependencies: [],
        targetGeneration: 'gen-skill-lifecycle',
        requestKey: `req_${randomUUID()}`,
        inputHash: `sha256:${'0'.repeat(64)}`,
        retainedSkillDigests: [
          {
            entryId: submitted.candidate.entryId,
            digest: submitted.candidate.candidateDigest,
          },
        ],
      });
      if (options?.omitSubmitter) {
        // write-time-exception: historical candidate stored without submitter fact
        proposeSkillCandidateInTx(tx, {
          id: submitted.candidate.id,
          entryId: submitted.candidate.entryId,
          producer: submitted.candidate.producer,
          submitter: null,
          summary: submitted.candidate.summary,
          createdAt: submitted.candidate.createdAt,
          baseDigest: submitted.candidate.baseDigest,
          candidateDigest: submitted.candidate.candidateDigest,
          evidenceRefs: submitted.candidate.evidenceRefs,
        });
      } else {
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
      }
      return readSupplyCatalogDocumentInTx(tx, owner);
    }
  );
  return { ...submitted, catalog };
}

function decideWorkspaceSkillCandidate(
  input: Omit<Parameters<typeof decideWorkspaceSkillCandidateRaw>[0], 'baseCatalog'>
): ResourceCatalogDocument {
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  decideWorkspaceSkillCandidateRaw({
    ...input,
    baseCatalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
  return withStagedDatabaseWrite(wsDbPath(input.dataRoot, input.workspaceId), 'workspace', (tx) => {
    if (input.decision === 'promoted') {
      const current = readSupplyCatalogHeadStateInTx(tx, owner);
      const cand = readSkillCandidateInTx(tx, input.candidateId)!;
      promoteSkillCandidateInTx(tx, {
        workspaceId: input.workspaceId,
        candidateId: input.candidateId,
        expectedBaseDigest: cand.baseDigest,
        candidatePayloadVerified: true,
        actor: input.decisionContext.actor as ActorRef,
        decisionId: `dec_${randomUUID()}`,
        decisionAuditRef: input.decisionContext.auditRef,
        publishedAt: input.decisionContext.decidedAt,
        expectedReadSet: {
          expectedRevision: current.revisionId,
          targetGeneration: 'gen-skill-lifecycle',
          dependencies: [],
        },
        resolvedDependencies: [],
        targetGeneration: 'gen-skill-lifecycle',
        requestKey: `req_${randomUUID()}`,
      });
    } else if (input.decision === 'rejected') {
      rejectSkillCandidateInTx(tx, {
        candidateId: input.candidateId,
        actor: input.decisionContext.actor,
        decisionAuditRef: input.decisionContext.auditRef,
        decidedAt: input.decisionContext.decidedAt,
      });
    } else {
      withdrawSkillCandidateInTx(tx, {
        candidateId: input.candidateId,
        actor: input.decisionContext.actor,
        hasWriteAuthority: true,
        isConfigurationOwner: Boolean(input.configurationOwner),
        decisionAuditRef: input.decisionContext.auditRef,
        decidedAt: input.decisionContext.decidedAt,
      });
    }
    return readSupplyCatalogDocumentInTx(tx, owner);
  });
}

function selectWorkspaceSkillDefault(
  input: Omit<Parameters<typeof selectWorkspaceSkillDefaultRaw>[0], 'baseCatalog'>
): ResourceCatalogDocument {
  const next = selectWorkspaceSkillDefaultRaw({
    ...input,
    baseCatalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
  return publishWorkspaceCatalog(input.dataRoot, input.workspaceId, next);
}

function setWorkspaceSkillPin(
  input: Omit<Parameters<typeof setWorkspaceSkillPinRaw>[0], 'baseCatalog'>
): ResourceCatalogDocument {
  const next = setWorkspaceSkillPinRaw({
    ...input,
    baseCatalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
  return publishWorkspaceCatalog(input.dataRoot, input.workspaceId, next);
}

function removeWorkspaceSkill(
  input: Omit<Parameters<typeof removeWorkspaceSkillRaw>[0], 'baseCatalog'>
): ResourceCatalogDocument {
  const next = removeWorkspaceSkillRaw({
    ...input,
    baseCatalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
  return publishWorkspaceCatalog(input.dataRoot, input.workspaceId, next);
}

async function purgeWorkspaceSkillVersion(input: {
  readonly admitDeletion?: () => void;
  readonly dataRoot: string;
  readonly digest: string;
  readonly entryId: string;
  readonly expectedRevision: number;
  readonly retainedReferences: readonly string[] | null | (() => readonly string[] | null);
  readonly workspaceId: string;
}): Promise<ResourceCatalogDocument> {
  purgeWorkspaceSkillVersionSync({
    baseCatalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    entryId: input.entryId,
    digest: input.digest,
    expectedRevision: input.expectedRevision,
    retainedReferences: input.retainedReferences,
    ...(input.admitDeletion ? { onAdmitted: () => input.admitDeletion!() } : {}),
  });
  return withStagedDatabaseWrite(wsDbPath(input.dataRoot, input.workspaceId), 'workspace', (tx) => {
    markSkillPayloadPurgedInTx(tx, {
      entryId: input.entryId,
      digest: input.digest,
      purgedAt: '2026-10-16T00:01:30.000Z',
      purgeAuditRef: `aud_${randomUUID()}`,
    });
    return readSupplyCatalogDocumentInTx(tx, {
      kind: 'workspace',
      workspaceId: input.workspaceId,
    });
  });
}

function readWorkspaceSkillVersion(
  input: Omit<Parameters<typeof readWorkspaceSkillVersionRaw>[0], 'catalog'>
) {
  return readWorkspaceSkillVersionRaw({
    ...input,
    catalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
}

function readWorkspaceSkillContent(
  input: Omit<Parameters<typeof readWorkspaceSkillContentRaw>[0], 'catalog'>
) {
  return readWorkspaceSkillContentRaw({
    ...input,
    catalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
}

function diffWorkspaceSkillVersions(
  input: Omit<Parameters<typeof diffWorkspaceSkillVersionsRaw>[0], 'catalog'>
) {
  return diffWorkspaceSkillVersionsRaw({
    ...input,
    catalog: readWorkspaceCatalog(input.dataRoot, input.workspaceId),
  });
}

/** Disposable retained Skill authority with exact real bytes. */
function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-skill-lifecycle-'));
  cpSync(template.dataRoot, dataRoot, { recursive: true });
  const input = {
    createdAt: '2026-10-16T00:00:00.000Z',
    dataRoot,
    producer: { id: template.userId, kind: 'user' as const },
    workspaceId: template.workspaceId,
  };
  const imported = importWorkspaceSkill({
    ...input,
    activate: true,
    displayName: 'Alpha',
    expectedRevision: 0,
    tree: tree('# Original'),
  });
  return { ...input, imported };
}

/** Complete submitted tree whose bytes define the version. */
function tree(text: string) {
  return [
    {
      kind: 'file' as const,
      path: 'SKILL.md',
      contentBase64: Buffer.from(
        `---\nname: alpha\ndescription: Exercise the Skill lifecycle.\n---\n${text}`
      ).toString('base64'),
    },
  ];
}

/** Projects the catalog of a Workspace as an export of it does. */
const exportCatalog = (f: { readonly dataRoot: string; readonly workspaceId: string }) =>
  projectCatalogExportFromDocument(
    readWorkspaceCatalog(f.dataRoot, f.workspaceId),
    join(f.dataRoot, 'workspaces', f.workspaceId, 'catalog')
  );

describe('Skill catalog lifecycle', () => {
  it.each([
    [
      'descriptive nested metadata',
      '---\nname: alpha\ndescription: Keep ecosystem metadata.\nmetadata:\n  internal: true\n  revision: 2\n  tags: [one, two]\n---\n# Exact body\n',
    ],
    [
      'ecosystem display name',
      '---\nname: "Release Notes Helper"\ndescription: Keep the authored display name.\n---\n# Exact body\n',
    ],
    [
      'BOM and CRLF',
      '\ufeff---\r\nname: alpha\r\ndescription: Keep exact bytes.\r\n---\r\n# Exact body\r\n',
    ],
  ])('imports unchanged %s without treating metadata as authority', (_label, content) => {
    const f = fixture();
    try {
      const expectedBase64 = Buffer.from(content).toString('base64');
      const expectedDigest = validateCatalogTree([
        { kind: 'file', path: 'SKILL.md', contentBase64: expectedBase64 },
      ]).digest;
      const submitted = [
        {
          kind: 'file' as const,
          path: 'SKILL.md',
          contentBase64: expectedBase64,
        },
      ];
      const admitted = importWorkspaceSkill({
        ...f,
        activate: false,
        displayName: 'Ecosystem Skill',
        id: f.imported.version.entryId,
        expectedRevision: f.imported.catalog.revision,
        tree: submitted,
      });
      expect(admitted.version.digest).toBe(expectedDigest);
      expect(
        readWorkspaceSkillContent({
          ...f,
          entryId: admitted.version.entryId,
          digest: admitted.version.digest,
          path: 'SKILL.md',
        }).contentBase64
      ).toBe(expectedBase64);
      expect(admitted.catalog.skills.entries[0]?.currentDigest).toBe(f.imported.version.digest);
      expect(admitted.catalog.skills.candidates).toEqual([]);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it.each(['???', 'Zg', 'Zg===', 'Zg==\n', 'Zh==', 'Zm9=', '-w==', '_w=='])(
    'rejects noncanonical transport base64 %j instead of changing its bytes',
    (contentBase64) => {
      expect(() =>
        validateCatalogTree([{ kind: 'file', path: 'source.bin', contentBase64 }])
      ).toThrow(CatalogInputError);
    }
  );

  it.each([{ contentBase64: 'eA==' }, { contentBase64: '' }, { executable: true }])(
    'rejects contradictory transport directory fields %j instead of dropping them',
    (fields) => {
      expect(() => validateCatalogTree([{ kind: 'directory', path: 'assets', ...fields }])).toThrow(
        CatalogInputError
      );
    }
  );

  it('preserves canonical binary and empty transport bytes and non-executable directories', () => {
    const result = validateCatalogTree([
      { kind: 'file', path: 'source.bin', contentBase64: 'AP/+' },
      { kind: 'file', path: 'empty.bin', contentBase64: '' },
      { kind: 'file', path: 'padded.bin', contentBase64: 'AQ==' },
      { kind: 'directory', path: 'assets', executable: false },
    ]);
    expect(result.entries).toEqual([
      { kind: 1, path: 'source.bin', content: Buffer.from([0, 255, 254]) },
      { kind: 1, path: 'empty.bin', content: Buffer.alloc(0) },
      { kind: 1, path: 'padded.bin', content: Buffer.from([1]) },
      { kind: 0, path: 'assets' },
    ]);
  });

  it('validates transport trees through the shared bounded hash without filesystem effects', () => {
    const source = [
      { kind: 'file' as const, path: 'references/source.bin', contentBase64: 'AAEC' },
      { kind: 'directory' as const, path: 'empty' },
    ];
    const result = validateCatalogTree(source);
    expect(result.entries).toEqual([
      { kind: 1, path: 'references/source.bin', content: Buffer.from([0, 1, 2]) },
      { kind: 0, path: 'empty' },
      { kind: 0, path: 'references' },
    ]);
    expect(result.digest).toBe(hashOpenKitTreeEntries(result.entries));
    expect(source).toHaveLength(2);
    expect(() => validateCatalogTree([...source, source[0]!])).toThrow(/duplicate path/);
    expect(() => validateCatalogTree([{ kind: 'file', path: '.git/config' }])).toThrow(
      /must not contain a .git path segment/
    );
    const tooManyEntries = Array.from({ length: 1_025 }, (_, index) => ({
      kind: 'file' as const,
      path: `f-${index}.txt`,
      contentBase64: '',
    }));
    expect(() => validateCatalogTree(tooManyEntries)).toThrow(/exceeds 1,024 entries/);
    const overByteLimit = [
      {
        kind: 'file' as const,
        path: 'a.bin',
        contentBase64: Buffer.alloc(8 * 1024 * 1024, 1).toString('base64'),
      },
      {
        kind: 'file' as const,
        path: 'b.bin',
        contentBase64: Buffer.alloc(8 * 1024 * 1024 + 1, 2).toString('base64'),
      },
    ];
    expect(() => validateCatalogTree(overByteLimit)).toThrow(/exceeds 16,777,216 file bytes/);
  });

  it('gives implicit and explicit ancestors the exact installed tree identity', () => {
    const f = fixture();
    try {
      const input = {
        ...f,
        activate: false,
        displayName: 'Alpha',
        id: f.imported.version.entryId,
        expectedRevision: f.imported.catalog.revision,
        tree: [
          ...tree('# With references'),
          {
            kind: 'file' as const,
            path: 'references/guide.md',
            contentBase64: Buffer.from('Exact reference bytes.').toString('base64'),
          },
        ],
      };
      const imported = importWorkspaceSkill(input);
      const actual = digestOpenKitTree(
        skillSnapshotPath(f.dataRoot, f.workspaceId, input.id, imported.version.digest)
      );
      expect(actual.digest).toBe(imported.version.digest);
      expect(imported.version.inventory.find((entry) => entry.path === 'references')).toEqual({
        executable: false,
        kind: 'directory',
        path: 'references',
        sha256: null,
        size: 0,
      });
      expect(
        readWorkspaceSkillContent({
          ...f,
          entryId: input.id,
          digest: imported.version.digest,
          path: 'references/guide.md',
        }).contentBase64
      ).toBe(Buffer.from('Exact reference bytes.').toString('base64'));
      const repeated = importWorkspaceSkill({
        ...input,
        expectedRevision: imported.catalog.revision,
        tree: [...input.tree, { kind: 'directory', path: 'references' }],
      });
      expect(repeated.version).toEqual(imported.version);
      expect(repeated.catalog.skills.versions).toEqual(imported.catalog.skills.versions);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  const invalidSkillTrees: Array<
    readonly [string, Parameters<typeof importWorkspaceSkill>[0]['tree']]
  > = [
    [
      'missing root',
      [
        {
          kind: 'file',
          path: 'notes.md',
          contentBase64: Buffer.from('# Notes').toString('base64'),
        },
      ],
    ],
    ['directory root', [{ kind: 'directory', path: 'SKILL.md' }]],
    [
      'invalid UTF-8',
      [
        {
          kind: 'file',
          path: 'SKILL.md',
          contentBase64: Buffer.from([255]).toString('base64'),
        },
      ],
    ],
    ...[
      '# Missing frontmatter',
      '---\nname: [broken\n---\n# Broken',
      '---\ndescription: Missing name.\n---\n# Missing',
      '---\nname: alpha\n---\n# Missing description',
    ].map((content): readonly [string, Parameters<typeof importWorkspaceSkill>[0]['tree']] => [
      'invalid metadata',
      [
        {
          kind: 'file',
          path: 'SKILL.md',
          contentBase64: Buffer.from(content).toString('base64'),
        },
      ],
    ]),
  ];

  it.each(invalidSkillTrees)(
    'refuses %s before changing catalog authority',
    (_reason, invalidTree) => {
      const f = fixture();
      try {
        const beforeHead = readWorkspaceHeadId(f.dataRoot, f.workspaceId);
        expect(() =>
          importWorkspaceSkill({
            ...f,
            activate: false,
            displayName: 'Invalid',
            expectedRevision: f.imported.catalog.revision,
            tree: invalidTree,
          })
        ).toThrow(CatalogInputError);
        expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(beforeHead);
      } finally {
        rmSync(f.dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('reads exact retained content and reports binary inventory differences after reload', () => {
    const f = fixture();
    try {
      const second = importWorkspaceSkill({
        ...f,
        activate: false,
        displayName: 'Alpha',
        expectedRevision: f.imported.catalog.revision,
        id: f.imported.version.entryId,
        tree: [
          ...tree('# Revised'),
          {
            kind: 'file' as const,
            path: 'asset.bin',
            contentBase64: Buffer.from([0, 255, 1]).toString('base64'),
          },
        ],
      });
      const base = { ...f, entryId: f.imported.version.entryId, digest: f.imported.version.digest };
      expect(readWorkspaceSkillVersion(base)).toEqual(f.imported.version);
      expect(readWorkspaceSkillContent({ ...base, path: 'SKILL.md' })).toEqual({
        contentBase64: tree('# Original')[0]!.contentBase64,
        digest: f.imported.version.digest,
        entryId: f.imported.version.entryId,
        path: 'SKILL.md',
      });
      const difference = diffWorkspaceSkillVersions({
        ...base,
        baseDigest: base.digest,
        candidateDigest: second.version.digest,
      });
      expect(difference.changes.map((change) => change.path)).toEqual(['SKILL.md', 'asset.bin']);
      expect(difference.changes[1]).toEqual({
        after: second.version.inventory.find((item) => item.path === 'asset.bin'),
        before: null,
        path: 'asset.bin',
      });
      expect(() => readWorkspaceSkillContent({ ...base, path: '../catalog.json' })).toThrow(
        CatalogNotFoundError
      );
      expect(readWorkspaceCatalog(f.dataRoot, f.workspaceId)).toEqual(second.catalog);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('publishes candidate content and lineage in one revision and rejects unknown bases before effects', () => {
    const f = fixture();
    try {
      const candidateInput = {
        ...f,
        baseDigest: `sha256:${'a'.repeat(64)}`,
        entryId: f.imported.version.entryId,
        expectedRevision: f.imported.catalog.revision,
        summary: 'Improve instructions.',
        tree: tree('# Improved'),
      };
      const beforeHead = readWorkspaceHeadId(f.dataRoot, f.workspaceId);
      expect(() => submitWorkspaceSkillCandidate(candidateInput)).toThrow(CatalogNotFoundError);
      expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(beforeHead);
      const submitted = submitWorkspaceSkillCandidate({
        ...candidateInput,
        baseDigest: f.imported.version.digest,
      });
      expect(submitted.catalog.revision).toBe(f.imported.catalog.revision + 1);
      expect(submitted.catalog.skills.entries).toEqual(f.imported.catalog.skills.entries);
      expect(submitted.catalog.skills.pins).toEqual([]);
      const persisted = readWorkspaceCatalog(f.dataRoot, f.workspaceId);
      expect(persisted).toEqual(submitted.catalog);
      expect(persisted.skills.candidates).toHaveLength(1);
      expect(persisted.skills.candidates[0]).toMatchObject({
        id: submitted.candidate.id,
        entryId: f.imported.version.entryId,
        baseDigest: f.imported.version.digest,
        candidateDigest: submitted.candidate.candidateDigest,
        disposition: 'proposed',
      });
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('refuses tampered retained versions for selection and pins without moving authority', () => {
    const f = fixture();
    try {
      writeFileSync(
        join(
          skillSnapshotPath(
            f.dataRoot,
            f.workspaceId,
            f.imported.version.entryId,
            f.imported.version.digest
          ),
          'SKILL.md'
        ),
        '# Tampered'
      );
      const input = {
        ...f,
        digest: f.imported.version.digest,
        entryId: f.imported.version.entryId,
        expectedRevision: f.imported.catalog.revision,
      };
      expect(() => selectWorkspaceSkillDefault(input)).toThrow(CatalogIntegrityError);
      expect(() => setWorkspaceSkillPin(input)).toThrow(CatalogIntegrityError);
      expect(readWorkspaceCatalog(f.dataRoot, f.workspaceId)).toEqual(f.imported.catalog);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('blocks future default selection and pins for removed entries while retaining history', () => {
    const f = fixture();
    try {
      const beforeRemovalContent = readWorkspaceSkillContent({
        ...f,
        entryId: f.imported.version.entryId,
        digest: f.imported.version.digest,
        path: 'SKILL.md',
      }).contentBase64;
      const removed = removeWorkspaceSkill({
        ...f,
        entryId: f.imported.version.entryId,
        expectedRevision: f.imported.catalog.revision,
      });
      const input = {
        ...f,
        digest: f.imported.version.digest,
        entryId: f.imported.version.entryId,
        expectedRevision: removed.revision,
      };
      expect(() => selectWorkspaceSkillDefault(input)).toThrow(CatalogNotFoundError);
      expect(() => setWorkspaceSkillPin(input)).toThrow(CatalogNotFoundError);
      const persisted = readWorkspaceCatalog(f.dataRoot, f.workspaceId);
      expect(persisted).toEqual(removed);
      expect(persisted.skills.entries).toContainEqual(
        expect.objectContaining({
          id: f.imported.version.entryId,
          availability: 'removed',
          currentDigest: null,
        })
      );
      expect(persisted.skills.versions).toEqual([f.imported.version]);
      expect(
        existsSync(
          skillSnapshotPath(
            f.dataRoot,
            f.workspaceId,
            f.imported.version.entryId,
            f.imported.version.digest
          )
        )
      ).toBe(true);
      expect(readWorkspaceSkillContent({ ...input, path: 'SKILL.md' }).contentBase64).toBe(
        beforeRemovalContent
      );
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('retains exact decision context, applies promotion once, and keeps pins fixed across rollback', () => {
    const f = fixture();
    try {
      const pin = setWorkspaceSkillPin({
        ...f,
        digest: f.imported.version.digest,
        entryId: f.imported.version.entryId,
        expectedPinDigest: null,
        expectedRevision: f.imported.catalog.revision,
      });
      const submitted = submitWorkspaceSkillCandidate({
        ...f,
        entryId: f.imported.version.entryId,
        baseDigest: f.imported.version.digest,
        expectedRevision: pin.revision,
        summary: 'Improve.',
        tree: tree('# Improved'),
      });
      const decisionContext = {
        actor: f.producer,
        auditRef: 'audit_fixture_decision',
        decidedAt: '2026-10-16T00:01:00.000Z',
      };
      const decision = {
        ...f,
        candidateId: submitted.candidate.id,
        decision: 'promoted' as const,
        decisionContext,
        expectedCurrentDigest: f.imported.version.digest,
        expectedRevision: submitted.catalog.revision,
      };
      expect(() =>
        decideWorkspaceSkillCandidate({ ...decision, expectedCurrentDigest: null })
      ).toThrow(CatalogConflictError);
      const promoted = decideWorkspaceSkillCandidate(decision);
      expect(promoted.skills.candidates[0]?.decision).toEqual(decisionContext);
      expect(promoted.skills.entries[0]?.currentDigest).toBe(submitted.candidate.candidateDigest);
      expect(promoted.skills.pins).toEqual(pin.skills.pins);
      expect(() =>
        decideWorkspaceSkillCandidate({ ...decision, expectedRevision: promoted.revision })
      ).toThrow(CatalogNotFoundError);
      const restored = selectWorkspaceSkillDefault({
        ...f,
        entryId: f.imported.version.entryId,
        digest: f.imported.version.digest,
        expectedCurrentDigest: submitted.candidate.candidateDigest,
        expectedRevision: promoted.revision,
      });
      expect(restored.skills.entries[0]?.currentDigest).toBe(f.imported.version.digest);
      expect(restored.skills.pins).toEqual(pin.skills.pins);
      expect(readWorkspaceCatalog(f.dataRoot, f.workspaceId)).toEqual(restored);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('enforces candidate withdrawal attribution and retains withdrawn history', () => {
    const f = fixture();
    try {
      const submitted = submitWorkspaceSkillCandidate({
        ...f,
        entryId: f.imported.version.entryId,
        baseDigest: f.imported.version.digest,
        expectedRevision: f.imported.catalog.revision,
        summary: 'Improve.',
        tree: tree('# Improved'),
      });
      const input = {
        ...f,
        candidateId: submitted.candidate.id,
        decision: 'withdrawn' as const,
        decisionContext: {
          actor: { id: testEntityId('usr', 'another_user'), kind: 'user' as const },
          auditRef: 'audit_fixture_withdrawal',
          decidedAt: '2026-10-16T00:01:00.000Z',
        },
        expectedRevision: submitted.catalog.revision,
      };
      expect(() => decideWorkspaceSkillCandidate(input)).toThrow(CatalogForbiddenError);
      const withdrawn = decideWorkspaceSkillCandidate({
        ...input,
        decisionContext: { ...input.decisionContext, actor: f.producer },
      });
      expect(withdrawn.skills.entries).toEqual(f.imported.catalog.skills.entries);
      expect(withdrawn.skills.candidates[0]?.disposition).toBe('withdrawn');
      expect(() =>
        decideWorkspaceSkillCandidate({
          ...input,
          configurationOwner: true,
          expectedRevision: withdrawn.revision,
        })
      ).toThrow(CatalogNotFoundError);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('retains original producer and source references separately from the authenticated submitter', () => {
    const f = fixture();
    try {
      const producer = { id: 'agent_origin', kind: 'agent' as const };
      const sourceRef = 'artifact:fixture/exact-version';
      // Access and exact Artifact resolution belong to the caller; this test covers native retention.
      const submitted = submitWorkspaceSkillCandidate({
        ...f,
        producer,
        submitter: f.producer,
        entryId: f.imported.version.entryId,
        baseDigest: f.imported.version.digest,
        expectedRevision: f.imported.catalog.revision,
        summary: 'Retain source lineage.',
        tree: tree('# Produced by the agent'),
        evidenceRefs: [sourceRef, 'turn:fixture'],
        uploadedSourceId: sourceRef,
      });
      expect(submitted.candidate).toMatchObject({
        producer,
        submitter: f.producer,
        evidenceRefs: [sourceRef, 'turn:fixture'],
      });
      const persistedAfterSubmit = readWorkspaceCatalog(f.dataRoot, f.workspaceId);
      expect(persistedAfterSubmit.skills.candidates[0]).toMatchObject({
        producer,
        submitter: f.producer,
        evidenceRefs: [sourceRef, 'turn:fixture'],
      });
      expect(
        submitted.catalog.skills.versions.find(
          (version) => version.digest === submitted.candidate.candidateDigest
        )
      ).toMatchObject({
        producer,
        provenance: { uploadedSourceId: sourceRef, baseDigest: f.imported.version.digest },
      });
      const withdrawn = decideWorkspaceSkillCandidate({
        ...f,
        candidateId: submitted.candidate.id,
        decision: 'withdrawn',
        decisionContext: {
          actor: f.producer,
          auditRef: 'audit_fixture_source_withdrawal',
          decidedAt: '2026-10-16T00:01:00.000Z',
        },
        expectedRevision: submitted.catalog.revision,
      });
      expect(withdrawn.skills.candidates[0]).toMatchObject({
        disposition: 'withdrawn',
        producer,
        submitter: f.producer,
        evidenceRefs: [sourceRef, 'turn:fixture'],
      });
      expect(readWorkspaceCatalog(f.dataRoot, f.workspaceId).skills.candidates[0]).toMatchObject({
        disposition: 'withdrawn',
        producer,
        submitter: f.producer,
        evidenceRefs: [sourceRef, 'turn:fixture'],
      });
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('keeps missing historical submitter facts inspectable without granting withdrawal authority', () => {
    const f = fixture();
    try {
      const submitted = submitWorkspaceSkillCandidate(
        {
          ...f,
          entryId: f.imported.version.entryId,
          baseDigest: f.imported.version.digest,
          expectedRevision: f.imported.catalog.revision,
          summary: 'A retained proposal.',
          tree: tree('# Proposed'),
        },
        { omitSubmitter: true }
      );
      expect(
        readWorkspaceCatalog(f.dataRoot, f.workspaceId).skills.candidates[0]?.submitter
      ).toBeNull();
      const input = {
        ...f,
        candidateId: submitted.candidate.id,
        decision: 'withdrawn' as const,
        decisionContext: {
          actor: f.producer,
          auditRef: 'audit_fixture_historical_withdrawal',
          decidedAt: '2026-10-16T00:01:00.000Z',
        },
        expectedRevision: submitted.catalog.revision,
      };
      expect(() => decideWorkspaceSkillCandidate(input)).toThrow(CatalogForbiddenError);
      expect(
        decideWorkspaceSkillCandidate({ ...input, configurationOwner: true }).skills.candidates[0]
          ?.disposition
      ).toBe('withdrawn');
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('compares the prior pin on set and clear without changing default selection', () => {
    const f = fixture();
    try {
      const input = {
        ...f,
        digest: f.imported.version.digest,
        entryId: f.imported.version.entryId,
        expectedPinDigest: null,
        expectedRevision: f.imported.catalog.revision,
      };
      expect(() =>
        setWorkspaceSkillPin({ ...input, expectedPinDigest: f.imported.version.digest })
      ).toThrow(CatalogConflictError);
      const pinned = setWorkspaceSkillPin(input);
      const second = importWorkspaceSkill({
        ...f,
        activate: false,
        displayName: 'Alpha',
        id: f.imported.version.entryId,
        expectedRevision: pinned.revision,
        tree: tree('# Second version'),
      });
      expect(() =>
        setWorkspaceSkillPin({
          ...input,
          digest: second.version.digest,
          expectedPinDigest: null,
          expectedRevision: second.catalog.revision,
        })
      ).toThrow(CatalogConflictError);
      expect(() =>
        setWorkspaceSkillPin({
          ...input,
          digest: null,
          expectedRevision: second.catalog.revision,
        })
      ).toThrow(CatalogConflictError);
      expect(readWorkspaceCatalog(f.dataRoot, f.workspaceId)).toEqual(second.catalog);
      const cleared = setWorkspaceSkillPin({
        ...input,
        digest: null,
        expectedPinDigest: f.imported.version.digest,
        expectedRevision: second.catalog.revision,
      });
      expect(cleared.skills.pins).toEqual([]);
      expect(cleared.skills.entries).toEqual(f.imported.catalog.skills.entries);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('refuses stale candidate promotion and retains an exact terminal rejection decision', () => {
    const f = fixture();
    try {
      const submitted = submitWorkspaceSkillCandidate({
        ...f,
        entryId: f.imported.version.entryId,
        baseDigest: f.imported.version.digest,
        expectedRevision: f.imported.catalog.revision,
        summary: 'Improve.',
        tree: tree('# Improved'),
      });
      const current = importWorkspaceSkill({
        ...f,
        activate: true,
        displayName: 'Alpha',
        id: f.imported.version.entryId,
        expectedRevision: submitted.catalog.revision,
        tree: tree('# A different revision'),
      });
      const decisionContext = {
        actor: f.producer,
        auditRef: 'audit_fixture_rejection',
        decidedAt: '2026-10-16T00:01:00.000Z',
      };
      const input = {
        ...f,
        candidateId: submitted.candidate.id,
        decision: 'promoted' as const,
        decisionContext,
        expectedCurrentDigest: current.version.digest,
        expectedRevision: current.catalog.revision,
      };
      expect(() => decideWorkspaceSkillCandidate(input)).toThrow(CatalogConflictError);
      expect(readWorkspaceCatalog(f.dataRoot, f.workspaceId)).toEqual(current.catalog);
      const rejected = decideWorkspaceSkillCandidate({ ...input, decision: 'rejected' });
      expect(rejected.skills.entries).toEqual(current.catalog.skills.entries);
      expect(rejected.skills.candidates[0]).toMatchObject({
        disposition: 'rejected',
        decision: decisionContext,
        baseDigest: f.imported.version.digest,
      });
      expect(() =>
        decideWorkspaceSkillCandidate({ ...input, expectedRevision: rejected.revision })
      ).toThrow(CatalogNotFoundError);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('admits a new-entry candidate with null base and no active selection', () => {
    const f = fixture();
    try {
      const submitted = submitWorkspaceSkillCandidate({
        ...f,
        entryId: 'beta',
        baseDigest: null,
        expectedRevision: f.imported.catalog.revision,
        summary: 'Create a new Skill.',
        tree: tree('# New Skill'),
      });
      expect(submitted.catalog.skills.entries.find((entry) => entry.id === 'beta')).toMatchObject({
        availability: 'available',
        currentDigest: null,
      });
      expect(
        submitted.catalog.skills.versions.find((version) => version.entryId === 'beta')?.provenance
          .baseDigest
      ).toBeNull();
      expect(submitted.catalog.skills.entries[0]).toEqual(f.imported.catalog.skills.entries[0]);
      expect(() =>
        submitWorkspaceSkillCandidate({
          ...f,
          entryId: 'beta',
          baseDigest: null,
          expectedRevision: submitted.catalog.revision,
          summary: 'Repeat without a base.',
          tree: tree('# Different'),
        })
      ).toThrow(CatalogInputError);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('requires complete external retention admission before purging only unreferenced bytes', async () => {
    const f = fixture();
    try {
      let admitted = false;
      const input = {
        ...f,
        digest: f.imported.version.digest,
        entryId: f.imported.version.entryId,
        expectedRevision: f.imported.catalog.revision,
        retainedReferences: null,
        admitDeletion: () => {
          expect(
            existsSync(
              skillSnapshotPath(
                f.dataRoot,
                f.workspaceId,
                f.imported.version.entryId,
                f.imported.version.digest
              )
            )
          ).toBe(true);
          admitted = true;
        },
      };
      await expect(async () => purgeWorkspaceSkillVersion(input)).rejects.toThrow(
        CatalogRetentionError
      );
      expect(admitted).toBe(false);
      try {
        await purgeWorkspaceSkillVersion(input);
      } catch (error) {
        expect((error as CatalogRetentionError).references).toEqual([
          'retention_authority_unavailable',
          'skill_default:alpha',
        ]);
      }
      const second = importWorkspaceSkill({
        ...f,
        activate: true,
        displayName: 'Alpha',
        id: input.entryId,
        expectedRevision: input.expectedRevision,
        tree: tree('# New current'),
      });
      await expect(async () =>
        purgeWorkspaceSkillVersion({
          ...input,
          expectedRevision: second.catalog.revision,
          retainedReferences: ['aep:fixture_retained'],
        })
      ).rejects.toThrow(CatalogRetentionError);
      expect(admitted).toBe(false);
      const purged = await purgeWorkspaceSkillVersion({
        ...input,
        expectedRevision: second.catalog.revision,
        retainedReferences: [],
      });
      expect(admitted).toBe(true);
      expect(
        existsSync(skillSnapshotPath(f.dataRoot, f.workspaceId, input.entryId, input.digest))
      ).toBe(false);
      expect(
        existsSync(
          skillSnapshotPath(f.dataRoot, f.workspaceId, input.entryId, second.version.digest)
        )
      ).toBe(true);
      expect(readWorkspaceSkillVersion(input)).toEqual({
        ...f.imported.version,
        contentState: 'purged',
      });
      expect(() => readWorkspaceSkillContent({ ...input, path: 'SKILL.md' })).toThrow(
        CatalogContentUnavailableError
      );
      expect(purged.skills.versions).toEqual(
        second.catalog.skills.versions.map((version) =>
          version.digest === input.digest ? { ...version, contentState: 'purged' } : version
        )
      );
      expect(purged.skills.entries).toEqual(second.catalog.skills.entries);
      const exported = exportCatalog(f);
      expect(exported.payloads).toHaveLength(1);
      expect(exported.payloads[0]?.payload.digest).toBe(second.version.digest);
      expect(exported.catalog.skills.versions).toEqual(purged.skills.versions);
      const restored = importWorkspaceSkill({
        ...f,
        activate: false,
        id: input.entryId,
        displayName: 'Alpha',
        expectedRevision: purged.revision,
        createdAt: '2026-10-16T00:02:00.000Z',
        producer: { id: testEntityId('usr', 'user_restore'), kind: 'user' },
        tree: tree('# Original'),
      });
      expect(restored.version).toEqual(f.imported.version);
      expect(restored.catalog.skills.entries).toEqual(purged.skills.entries);
      expect(readWorkspaceSkillContent({ ...input, path: 'SKILL.md' }).contentBase64).toBe(
        tree('# Original')[0]!.contentBase64
      );
      rmSync(skillSnapshotPath(f.dataRoot, f.workspaceId, input.entryId, second.version.digest), {
        recursive: true,
        force: true,
      });
      expect(() => exportCatalog(f)).toThrow(CatalogContentUnavailableError);
      expect(
        readWorkspaceCatalog(f.dataRoot, f.workspaceId).skills.versions.find(
          (version) => version.digest === second.version.digest
        )?.contentState
      ).toBe('retained');
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('refuses a linked snapshot parent before reading or deleting outside the owned root', async () => {
    const f = fixture();
    try {
      const second = importWorkspaceSkill({
        ...f,
        activate: true,
        displayName: 'Alpha',
        id: f.imported.version.entryId,
        expectedRevision: f.imported.catalog.revision,
        tree: tree('# Current'),
      });
      const snapshot = skillSnapshotPath(
        f.dataRoot,
        f.workspaceId,
        f.imported.version.entryId,
        f.imported.version.digest
      );
      const parent = join(snapshot, '..');
      const outside = join(f.dataRoot, 'outside-snapshots');
      renameSync(parent, outside);
      symlinkSync(outside, parent, 'dir');
      const input = {
        ...f,
        digest: f.imported.version.digest,
        entryId: f.imported.version.entryId,
        expectedRevision: second.catalog.revision,
        retainedReferences: [],
      };
      expect(() => readWorkspaceSkillContent({ ...input, path: 'SKILL.md' })).toThrow(
        CatalogIntegrityError
      );
      await expect(async () => purgeWorkspaceSkillVersion(input)).rejects.toThrow(
        CatalogIntegrityError
      );
      const retained = join(outside, f.imported.version.digest.slice('sha256:'.length), 'SKILL.md');
      expect(existsSync(retained)).toBe(true);
      expect(readFileSync(retained).toString('base64')).toBe(tree('# Original')[0]!.contentBase64);
      const proposed = tree('# Another version');
      const proposedDigest = hashOpenKitTreeEntries(
        proposed.map((entry) => ({
          content: Buffer.from(entry.contentBase64, 'base64'),
          kind: 1 as const,
          path: entry.path,
        }))
      );
      const outsideStaging = join(outside, `${proposedDigest.slice('sha256:'.length)}.staging`);
      mkdirSync(outsideStaging);
      writeFileSync(join(outsideStaging, 'sentinel'), 'Outside staging bytes.');
      expect(() =>
        importWorkspaceSkill({
          ...f,
          activate: false,
          displayName: 'Alpha',
          expectedRevision: second.catalog.revision,
          id: f.imported.version.entryId,
          tree: proposed,
        })
      ).toThrow();
      expect(existsSync(join(outsideStaging, 'sentinel'))).toBe(true);
      expect(readFileSync(join(outsideStaging, 'sentinel'), 'utf8')).toBe('Outside staging bytes.');
      expect(readWorkspaceCatalog(f.dataRoot, f.workspaceId)).toEqual(second.catalog);
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });
});
