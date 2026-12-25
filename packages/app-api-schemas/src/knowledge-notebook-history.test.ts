import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES,
  KnowledgeNotebookDiffRequestSchema,
  KnowledgeNotebookDiffResponseSchema,
  KnowledgeNotebookHistoryRequestSchema,
  KnowledgeNotebookHistoryResponseSchema,
  RestoreKnowledgeNotebookRequestSchema,
  RestoreKnowledgeNotebookResponseSchema,
} from './index.js';

const workspaceId = allocateEntityId('ws');
const userId = allocateEntityId('usr');
const requestId = '11111111-1111-4111-8111-111111111111';

const rev1 = '1'.repeat(64);
const rev2 = '2'.repeat(64);
const rev3 = '3'.repeat(64);
const rev10 = 'a'.repeat(64);

describe('knowledge notebook history, diff, and restore schemas', () => {
  it('bounds KnowledgeNotebookHistoryRequestSchema pagination limit and rejects unknown fields', () => {
    expect(KnowledgeNotebookHistoryRequestSchema.parse({})).toEqual({});
    expect(KnowledgeNotebookHistoryRequestSchema.parse({ revision: rev10, limit: 100 })).toEqual({
      revision: rev10,
      limit: 100,
    });

    for (const invalid of [
      { revision: '' },
      { revision: 'a'.repeat(40) },
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { workspaceId },
    ]) {
      expect(KnowledgeNotebookHistoryRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('Separates available and unavailable rows in KnowledgeNotebookHistoryResponseSchema without leaking denied fields', () => {
    const valid = {
      notebookRevision: rev2,
      revisions: [
        {
          revision: rev2,
          parentRevision: rev1,
          availability: 'available' as const,
          summary: 'Update architecture overview',
          producer: { kind: 'user' as const, id: userId },
          changedPaths: ['architecture/overview.md'],
        },
        {
          revision: rev1,
          parentRevision: null,
          availability: 'unavailable' as const,
        },
      ],
      nextRevision: null,
    };
    expect(KnowledgeNotebookHistoryResponseSchema.parse(valid).revisions).toHaveLength(2);

    expect(
      KnowledgeNotebookHistoryResponseSchema.safeParse({
        ...valid,
        revisions: [
          {
            revision: rev1,
            parentRevision: null,
            availability: 'unavailable',
            summary: 'leaked summary',
          },
        ],
      }).success
    ).toBe(false);
  });

  it('requires unique valid notebook page IDs and literal forRestore in KnowledgeNotebookDiffRequestSchema', () => {
    expect(
      KnowledgeNotebookDiffRequestSchema.parse({
        baseRevision: rev1,
        fromRevision: rev2,
        pageIds: ['architecture/overview', 'ops/runbook'],
        forRestore: true,
      }).pageIds
    ).toEqual(['architecture/overview', 'ops/runbook']);

    for (const invalid of [
      { baseRevision: rev1, fromRevision: rev2, pageIds: [] },
      { baseRevision: rev1, fromRevision: rev2, pageIds: ['ops/runbook', 'ops/runbook'] },
      { baseRevision: rev1, fromRevision: rev2, pageIds: ['../traversal'] },
      { baseRevision: rev1, fromRevision: rev2, pageIds: ['already.md'] },
      { baseRevision: rev1, fromRevision: rev2, forRestore: false },
    ]) {
      expect(KnowledgeNotebookDiffRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('enforces the combined UTF-8 byte budget across before and after text in KnowledgeNotebookDiffResponseSchema', () => {
    const halfLimit = 'a'.repeat(KNOWLEDGE_NOTEBOOK_DIFF_TEXT_LIMIT_BYTES / 2);
    const baseDiff = {
      baseRevision: rev1,
      fromRevision: rev2,
      forRestore: true,
      truncated: false,
      changes: [
        {
          path: 'ops/runbook.md',
          before: halfLimit,
          after: halfLimit,
        },
      ],
    };
    expect(KnowledgeNotebookDiffResponseSchema.parse(baseDiff).changes).toHaveLength(1);

    expect(
      KnowledgeNotebookDiffResponseSchema.safeParse({
        ...baseDiff,
        changes: [
          {
            path: 'ops/runbook.md',
            before: halfLimit,
            after: `${halfLimit}x`,
          },
        ],
      }).success
    ).toBe(false);
  });

  it('validates RestoreKnowledgeNotebookRequestSchema and binds RestoreKnowledgeNotebookResponseSchema receipt operation to knowledge.notebook.restore', () => {
    expect(
      RestoreKnowledgeNotebookRequestSchema.parse({
        requestId,
        baseRevision: rev2,
        fromRevision: rev1,
        pageIds: ['ops/runbook'],
        summary: 'Restore runbook to rev-1',
        confirmRemoval: true,
      }).confirmRemoval
    ).toBe(true);

    expect(
      RestoreKnowledgeNotebookRequestSchema.safeParse({
        requestId,
        baseRevision: rev2,
        fromRevision: rev1,
        pageIds: ['ops/runbook'],
        summary: 'x'.repeat(4097),
      }).success
    ).toBe(false);

    const validResponse = {
      outcome: 'published' as const,
      ownerScope: { kind: 'workspace' as const, workspaceId },
      baseRevision: rev2,
      notebookRevision: rev3,
      changedPageIds: ['ops/runbook'],
      receiptRef: {
        operation: 'knowledge.notebook.restore' as const,
        requestId,
        ownerScope: { kind: 'workspace' as const, workspaceId },
      },
    };
    expect(RestoreKnowledgeNotebookResponseSchema.parse(validResponse).receiptRef.operation).toBe(
      'knowledge.notebook.restore'
    );

    expect(
      RestoreKnowledgeNotebookResponseSchema.safeParse({
        ...validResponse,
        receiptRef: {
          ...validResponse.receiptRef,
          operation: 'knowledge.notebook.update',
        },
      }).success
    ).toBe(false);
  });
});
