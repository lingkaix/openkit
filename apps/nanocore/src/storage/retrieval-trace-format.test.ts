// openkit-test-platform: posix

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeRetrievalTraceSchema } from '@openkit/protocol/retained';

import { expect, it } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  publishRetrievalTrace,
  readRetrievalTrace,
  readTurnRetrievalTraces,
  retrievalTraceRelativePath,
} from './retrieval-traces.js';
import {
  parseWorkspaceRetrievalTraceFile,
  writeWorkspacePortableExportState,
} from './workspace-portable-file-state.js';

it('keeps exact retrieval exclusions across native reads and Workspace export', () => {
  const workspaceId = testEntityId('ws', 'trace');
  const threadId = testEntityId('th', 'trace');
  const turnId = testEntityId('tu', 'trace');
  const reference = {
    scopeId: `retrieval-trace/turn/${workspaceId}/${threadId}/${turnId}`,
    objectId: testEntityId('krt', 'trace'),
  };
  const sourceScope = `page/workspace/${workspaceId}/${testEntityId('kb', 'trace')}`;
  const reasons =
    KnowledgeRetrievalTraceSchema.shape.excluded.element.shape.eligibilityReason.unwrap().options;
  const trace = KnowledgeRetrievalTraceSchema.parse({
    traceId: reference.objectId,
    queryContext: {
      serverId: testEntityId('dep', 'trace'),
      workspaceId,
      threadId,
      turnId,
      actor: { kind: 'user', id: testEntityId('usr', 'trace') },
    },
    sourceScope,
    notebookRevision: 'published',
    caller: 'app-api',
    requestDigest: `sha256:${'a'.repeat(64)}`,
    retrievalParameters: {
      limit: 3,
      pinnedReferences: [],
      states: ['active'],
      sourceScope: 'workspace',
    },
    selected: [],
    excluded: [
      ...reasons.map((eligibilityReason) => ({
        reference: { scopeId: sourceScope, objectId: eligibilityReason },
        revision: 'published',
        contentDigest: `sha256:${'b'.repeat(64)}`,
        sourceReferences: [],
        reason: 'lower_conformance',
        eligibilityReason,
      })),
      {
        reference: { scopeId: sourceScope, objectId: 'unreadable' },
        revision: null,
        contentDigest: null,
        sourceReferences: [],
        reason: 'lower_conformance',
      },
    ],
    createdAt: '2026-10-19T00:00:00.000Z',
  });
  const root = mkdtempSync(join(tmpdir(), 'trace-evidence-'));
  try {
    publishRetrievalTrace(root, reference, trace);
    const path = retrievalTraceRelativePath(reference);
    const published = readFileSync(join(root, path), 'utf8');
    const expected = { ...trace, schemaVersion: 1 };
    expect(JSON.parse(published)).toStrictEqual(expected);
    expect.soft(readRetrievalTrace(root, reference)).toStrictEqual(trace);
    expect
      .soft(readTurnRetrievalTraces(root, workspaceId, threadId, turnId))
      .toStrictEqual([{ reference, trace }]);
    const parsed = parseWorkspaceRetrievalTraceFile(path, published, workspaceId);
    writeWorkspacePortableExportState(root, {
      retrievalTraceFiles: new Map([[path, parsed.trace]]),
      workspaceConfig: null,
      workspaceSchema: null,
      nativeKnowledgePages: new Map(),
      workerContextPackageFiles: new Map(),
    });
    const exported = readFileSync(join(root, 'workspace-files', path), 'utf8');
    expect.soft(JSON.parse(exported)).toStrictEqual(expected);
    expect
      .soft(parseWorkspaceRetrievalTraceFile(path, exported, workspaceId))
      .toStrictEqual({ reference, trace });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
