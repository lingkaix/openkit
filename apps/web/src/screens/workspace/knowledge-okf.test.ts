import { describe, expect, it } from 'vitest';
import {
  composeUserAuthoredKnowledgePage,
  KNOWLEDGE_PAGE_STATES,
  patchKnowledgePageTitleBody,
  readKnowledgePageDisplay,
} from './knowledge-okf';

const WORKSPACE_ID = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
const PATH = 'notes/mem1.md';

/** Reads the frontmatter line for one exact key from composed page bytes. */
function frontmatterLine(content: string, key: string): string | undefined {
  return content
    .split('\n')
    .find((line) => line.startsWith(`${key}:`))
    ?.slice(key.length + 1)
    .trim();
}

describe('Knowledge OKF page editing', () => {
  it('preserves unknown YAML front matter keys through a title/body edit', () => {
    const original = [
      '---',
      'type: KnowledgePage',
      'title: Original title',
      'status: stable',
      'sources: []',
      'generated: {by: human:web, at: "2026-10-16T00:00:00.000Z", extra: kept}',
      'x-openkit-schema-version: openkit-scope-knowledge-schema-v2',
      `x-openkit-scope: {kind: workspace, workspaceId: ${WORKSPACE_ID}}`,
      'x-openkit-required-features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
      'x-openkit-review-state: user-authored',
      'x-openkit-sensitivity: normal',
      'x-openkit-freshness: unknown',
      'custom: {preserved: [one, two]}',
      '---',
      'Original body.',
      '',
    ].join('\n');

    const edited = patchKnowledgePageTitleBody({
      path: PATH,
      content: original,
      title: 'Edited title',
      body: 'Edited body.',
    });

    expect(readKnowledgePageDisplay(PATH, edited)).toEqual({
      title: 'Edited title',
      body: 'Edited body.',
      type: 'KnowledgePage',
      state: 'stable',
      updatedAt: '2026-10-16T00:00:00.000Z',
    });
    expect(edited).toMatch(/custom:\s*\{\s*preserved:\s*\[\s*one,\s*two\s*\]\s*\}/);
    expect(edited).toContain('extra: kept');
    expect(edited).not.toContain('Original title');
    expect(edited).not.toContain('Original body.');
  });

  it('composes readable OKF 0.3 display fields for a new human page', () => {
    const content = composeUserAuthoredKnowledgePage({
      workspaceId: WORKSPACE_ID,
      path: PATH,
      title: 'Write in English; keep answers concise',
      body: 'Prefer short replies.',
      timestamp: '2026-10-16T00:00:00.000Z',
    });
    expect(frontmatterLine(content, 'x-openkit-required-features')).toBe('');
    expect(frontmatterLine(content, 'requiredFeatures')).toBeUndefined();
    expect(frontmatterLine(content, 'openkit_status')).toBeUndefined();
    expect(readKnowledgePageDisplay(PATH, content)).toEqual({
      title: 'Write in English; keep answers concise',
      body: 'Prefer short replies.',
      type: 'KnowledgePage',
      state: 'stable',
      updatedAt: '2026-10-16T00:00:00.000Z',
    });
  });

  it.each(KNOWLEDGE_PAGE_STATES)('composes selectable OKF 0.3 status %s', (state) => {
    const content = composeUserAuthoredKnowledgePage({
      workspaceId: WORKSPACE_ID,
      path: PATH,
      title: 'Lifecycle page',
      body: 'Body.',
      state,
      timestamp: '2026-10-16T00:00:00.000Z',
    });

    expect(readKnowledgePageDisplay(PATH, content).state).toBe(state);
    expect(frontmatterLine(content, 'status')).toBe(state);
    expect(frontmatterLine(content, 'openkit_status')).toBeUndefined();
  });

  it('changes only the status field when an edit selects a new status', () => {
    const original = composeUserAuthoredKnowledgePage({
      workspaceId: WORKSPACE_ID,
      path: PATH,
      title: 'Deprecate me',
      body: 'Body.',
      timestamp: '2026-10-16T00:00:00.000Z',
    });
    const deprecated = patchKnowledgePageTitleBody({
      path: PATH,
      content: original,
      state: 'deprecated',
    });

    expect(readKnowledgePageDisplay(PATH, deprecated)).toEqual({
      title: 'Deprecate me',
      body: 'Body.',
      type: 'KnowledgePage',
      state: 'deprecated',
      updatedAt: '2026-10-16T00:00:00.000Z',
    });
    expect(frontmatterLine(deprecated, 'status')).toBe('deprecated');
    expect(deprecated).toContain('x-openkit-review-state: user-authored');
    expect(deprecated).toContain(`workspaceId: ${WORKSPACE_ID}`);
  });

  it('reports no selectable status for unrecognized or absent status values', () => {
    const stable = composeUserAuthoredKnowledgePage({
      workspaceId: WORKSPACE_ID,
      path: PATH,
      title: 'Odd state',
      body: 'Body.',
      timestamp: '2026-10-16T00:00:00.000Z',
    });

    expect(
      readKnowledgePageDisplay(PATH, stable.replace('status: stable', 'status: deleted')).state
    ).toBeNull();
    expect(readKnowledgePageDisplay(PATH, 'No frontmatter here.\n').state).toBeNull();
  });
});
