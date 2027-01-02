import { describe, expect, it } from 'vitest';

import { agentKindDescriptor } from './config-kind-descriptors.js';

/**
 * Creates one complete opaque runtime declaration for the standing Agent.
 *
 * @param kind Descriptive runtime kind.
 * @param adapter Opaque worker-side adapter id.
 * @returns Authored runtime declaration.
 */
function workerRuntime(kind = 'codex', adapter = 'codex-app-server'): Record<string, unknown> {
  return {
    adapter,
    binaries: [
      { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
      { id: kind, path: `/usr/local/bin/${kind}` },
    ],
    image: {
      kind: 'reference',
      pullPolicy: 'if-not-present',
      ref: `ghcr.io/openkit/worker-${kind}:test`,
    },
    kind,
  };
}

function logicalModels() {
  return { preferredLogicalModelId: 'reasoning', allowedLogicalModelIds: ['reasoning'] };
}

describe('agent manifest MCP entries', () => {
  it('rejects executable or credential-bearing MCP entries', () => {
    const key = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_unsafe_mcp',
    } as const;
    const expectedMcp = [{ id: 'github' }];
    const document = {
      schemaVersion: 2,
      id: key.instanceId,
      displayName: 'MCP selection',
      models: logicalModels(),
      runtime: workerRuntime(),
      mcp: [{ id: 'github' }],
    };
    expect(agentKindDescriptor.parseDocument(document, key).document.mcp).toEqual(expectedMcp);
    for (const field of [{ command: 'git' }, { credentialRef: 'env:GITHUB_TOKEN' }]) {
      expect(() =>
        agentKindDescriptor.parseDocument({ ...document, mcp: [{ id: 'github', ...field }] }, key)
      ).toThrow(/Unrecognized key/);
    }
  });
});
