import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ListKnowledgeNotebookResponseSchema,
  UpdateKnowledgeNotebookRequestSchema,
} from './knowledge-notebook.js';
import { KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS } from './knowledge-operation-definitions.js';

/** Human payloads carry exact content intent and one fixed base, never publication authority. */
function request() {
  return {
    requestId: randomUUID(),
    baseRevision: '1'.repeat(64),
    changes: [{ path: 'index.md', content: '# Notebook' }],
    summary: 'Update navigation',
  };
}

describe('Fixed-base notebook publication contract', () => {
  it('preserves exact text and treats revisions as opaque content-owner values', () => {
    const value = request();
    expect(UpdateKnowledgeNotebookRequestSchema.parse(value)).toEqual(value);
    const definition = KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS['knowledge.notebook.update'];
    expect(definition.mutating).toBe(true);
    expect(definition.policyOperation).toBe('knowledge.write');
    expect(
      definition.inputSchema.parse({
        ...value,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      }).changes
    ).toEqual(value.changes);
  });

  it('refuses null edits and directs removal to the confirmed delete operation', () => {
    const value = { ...request(), changes: [{ path: 'index.md', content: null }] };
    const definition = KNOWLEDGE_NOTEBOOK_OPERATION_DEFINITIONS['knowledge.notebook.update'];
    for (const result of [
      UpdateKnowledgeNotebookRequestSchema.safeParse(value),
      definition.inputSchema.safeParse({
        ...value,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      }),
    ]) {
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ['changes', 0, 'content'],
            message: expect.stringContaining('knowledge.notebook.delete'),
          }),
        ])
      );
    }
  });

  it.each(['../outside.md', '/outside.md', 'a\\b.md', '.git/config.md', 'a.md.md', 'A.md'])(
    'refuses unsafe bundle paths: %s',
    (path) => {
      expect(
        UpdateKnowledgeNotebookRequestSchema.safeParse({
          ...request(),
          changes: [{ path, content: 'No' }],
        }).success
      ).toBe(false);
    }
  );

  it('requires a fixed base and refuses authority fields or duplicate changed paths', () => {
    const value = request();
    expect(
      UpdateKnowledgeNotebookRequestSchema.safeParse({ ...value, baseRevision: '' }).success
    ).toBe(false);
    expect(
      UpdateKnowledgeNotebookRequestSchema.safeParse({ ...value, baseRevision: '1'.repeat(40) })
        .success
    ).toBe(false);
    expect(
      UpdateKnowledgeNotebookRequestSchema.safeParse({
        ...value,
        actor: { kind: 'user', id: 'another-owner' },
      }).success
    ).toBe(false);
    expect(
      UpdateKnowledgeNotebookRequestSchema.safeParse({
        ...value,
        changes: [...value.changes, ...value.changes],
      }).success
    ).toBe(false);
    expect(UpdateKnowledgeNotebookRequestSchema.safeParse({ ...value, changes: [] }).success).toBe(
      false
    );
  });
});

describe('Workspace Knowledge collection identity', () => {
  it('exposes the exact selected Knowledge Base even for an empty collection', () => {
    const knowledgeBaseId = 'kb_0190f4c8-0000-7000-8000-000000000001';
    const response = { knowledgeBaseId, notebookRevision: '1'.repeat(64), pages: [] };
    expect(ListKnowledgeNotebookResponseSchema.parse(response)).toEqual(response);
    expect(
      ListKnowledgeNotebookResponseSchema.safeParse({
        notebookRevision: response.notebookRevision,
        pages: [],
      }).success
    ).toBe(false);
    expect(
      ListKnowledgeNotebookResponseSchema.safeParse({
        ...response,
        knowledgeBaseId: 'ws_0190f4c8-0000-7000-8000-000000000001',
      }).success
    ).toBe(false);
  });
});
