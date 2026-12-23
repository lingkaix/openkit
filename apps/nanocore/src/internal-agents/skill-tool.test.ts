import { describe, expect, it } from 'vitest';
import { OperationError } from '../operation-error.js';
import { createSkillReadTool } from './skill-tool.js';

/** One Skill in the catalog, pinned to its first version. */
const CATALOG = {
  skills: [
    {
      id: 'house-rules',
      displayName: 'House rules',
      description: 'How this house works.',
      availability: 'available',
      currentDigest: `sha256:${'b'.repeat(64)}`,
      pinDigest: `sha256:${'a'.repeat(64)}`,
      versions: [
        { digest: `sha256:${'a'.repeat(64)}`, contentState: 'retained', createdAt: 'x' },
        { digest: `sha256:${'b'.repeat(64)}`, contentState: 'retained', createdAt: 'y' },
      ],
    },
  ],
};

const run = (tool: ReturnType<typeof createSkillReadTool>, value: object) =>
  tool.execute(value, {
    signal: new AbortController().signal,
    toolOccurrence: 1,
  } as Parameters<typeof tool.execute>[1]);

describe('skill.read', () => {
  it('asks the catalog for each listing, and lists nothing once the person lost access', async () => {
    let allowed = true;
    const tool = createSkillReadTool({
      workspaceId: 'ws_own',
      skillIds: ['house-rules'],
      invoke: (async (id: string) => {
        if (id !== 'catalog.read') throw new Error(`unexpected ${id}`);
        if (!allowed) throw new OperationError('workspace_access_denied', 'Denied.', 403);
        return CATALOG;
      }) as Parameters<typeof createSkillReadTool>[0]['invoke'],
    });
    const first = await run(tool, {});
    expect(first.isError).toBe(false);
    expect(JSON.stringify(first.content)).toContain('House rules');
    allowed = false;
    const second = await run(tool, {});
    expect(second.isError).toBe(true);
    expect(JSON.stringify(second.content)).not.toContain('House rules');
    expect(JSON.stringify(second.content)).toContain('workspace_access_denied');
  });
});
