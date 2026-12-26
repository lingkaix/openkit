import { describe, expect, it } from 'vitest';
import {
  ReadKnowledgeProposalRequestSchema,
  ReadKnowledgeProposalResponseSchema,
} from './knowledge-proposal-preview.js';

const tuple = {
  proposalId: `kp_${'a'.repeat(64)}`,
  versionNumber: 1,
  kind: 'edit' as const,
  baseRevision: '1'.repeat(64),
  candidateRevision: '2'.repeat(64),
  paths: ['note.md'],
};

describe('exact Proposal preview contract', () => {
  it('admits only a saved Proposal selector and bounded complete inventory or chunk projections', () => {
    const request = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      proposalId: tuple.proposalId,
    };
    expect(ReadKnowledgeProposalRequestSchema.parse(request).offset).toBe(0);
    for (const invalid of [
      { ...request, path: '../secret.md' },
      { ...request, offset: 1 },
      { ...request, path: 'note.md', offset: -1 },
      { ...request, revision: 'arbitrary' },
    ])
      expect(ReadKnowledgeProposalRequestSchema.safeParse(invalid).success).toBe(false);
    expect(ReadKnowledgeProposalResponseSchema.parse(tuple)).toEqual(tuple);
    expect(
      ReadKnowledgeProposalResponseSchema.parse({
        ...tuple,
        path: 'note.md',
        before: null,
        after: '',
        nextOffset: null,
      })
    ).toMatchObject({ before: null, after: '' });
    expect(
      ReadKnowledgeProposalResponseSchema.parse({
        ...tuple,
        versionNumber: 2,
        previousVersion: {
          versionNumber: 1,
          baseRevision: '0'.repeat(64),
          candidateRevision: '3'.repeat(64),
        },
        path: 'note.md',
        previousBase: 'A',
        before: 'B',
        after: 'C',
        nextOffset: null,
      })
    ).toMatchObject({ previousBase: 'A', before: 'B', after: 'C' });
    for (const invalid of [
      { ...tuple, paths: [] },
      { ...tuple, paths: [], path: 'note.md', before: null, after: '', nextOffset: null },
      { ...tuple, path: 'other.md', before: null, after: '', nextOffset: null },
      { ...tuple, before: '' },
      { ...tuple, previousBase: 'A' },
      { ...tuple, path: 'note.md', before: '', after: 'x'.repeat(4097), nextOffset: 4096 },
      { ...tuple, baseRevision: 'x'.repeat(65536) },
    ])
      expect(ReadKnowledgeProposalResponseSchema.safeParse(invalid).success).toBe(false);
  });
});
