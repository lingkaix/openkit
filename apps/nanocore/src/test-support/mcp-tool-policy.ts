import { type PolicyDocumentV1, PolicyPermissionV1Schema } from '@openkit/protocol';
import type { InterceptionInput } from '../policy/interception.js';

/** Explicit synthetic condition for common pipeline tests; this does not admit native authority. */
export function withHumanMcpApproval(
  input: Pick<InterceptionInput, 'document' | 'proposal'>
): PolicyDocumentV1 {
  const { workspaceId, resource, subject } = input.proposal;
  if (resource.kind !== 'mcp-tool') throw new Error('MCP Tool condition requires an MCP resource.');
  const { serverId, toolName } = resource;
  return {
    ...input.document,
    statements: [
      ...input.document.statements,
      PolicyPermissionV1Schema.parse({
        id: 'human-tool-condition',
        kind: 'permission',
        state: 'active',
        effect: 'require_approval',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: subject.responsibleHumanId },
        authority: { kind: 'human', userId: subject.responsibleHumanId },
        authoredAt: '2026-10-18T00:00:00Z',
        scope: {
          subjects: [subject.principal],
          actions: ['tool.use'],
          resources: [{ kind: 'mcp-tool', workspaceId, serverId, toolName }],
        },
        lifetime: {
          anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId },
        },
      }),
    ],
  };
}
