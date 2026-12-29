import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseAgentManifestsFromEntries } from './agents-loader.js';
import { agentKindDescriptor } from './config-kind-descriptors.js';
import { readConfigTreeSync } from './runtime-config-file-ops.js';

/**
 * Creates a temporary data root with a agents config directory.
 *
 * @returns Agents directory and data-root paths.
 */
function createAgentRoot(): { dataRoot: string; agentsRoot: string } {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-agents-'));
  const agentsRoot = join(dataRoot, 'config', 'agents');

  mkdirSync(agentsRoot, { recursive: true });

  return { dataRoot, agentsRoot };
}

/**
 * Creates one complete opaque runtime declaration for loader fixtures.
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

function loadAgentManifests(dataRoot: string) {
  return parseAgentManifestsFromEntries(readConfigTreeSync({ dataRoot, scope: 'all' }).agents);
}

describe('agent manifest MCP entries', () => {
  it('rejects executable or credential-bearing MCP entries on a standing Agent', () => {
    const key = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'agent',
      instanceId: 'agent_unsafe_mcp',
    } as const;
    const document = {
      schemaVersion: 2,
      id: key.instanceId,
      displayName: 'MCP selection',
      models: logicalModels(),
      runtime: workerRuntime(),
      mcp: [{ id: 'github' }],
    };
    expect(agentKindDescriptor.parseDocument(document, key).document.mcp).toEqual(document.mcp);
    for (const field of [{ command: 'git' }, { credentialRef: 'env:GITHUB_TOKEN' }]) {
      expect(() =>
        agentKindDescriptor.parseDocument({ ...document, mcp: [{ id: 'github', ...field }] }, key)
      ).toThrow(/Unrecognized key/);
    }
  });

  it('rejects executable or credential-bearing MCP entries', () => {
    const { dataRoot, agentsRoot } = createAgentRoot();
    writeFileSync(
      join(agentsRoot, 'unsafe-mcp.agent.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'agent_unsafe_mcp',
        displayName: 'Unsafe MCP',
        models: logicalModels(),
        runtime: workerRuntime(),
        mcp: [{ id: 'github', mode: 'agent.local', credentialRef: 'env:GITHUB_TOKEN' }],
      })
    );

    const result = loadAgentManifests(dataRoot);

    expect(result.manifests).toEqual([]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: 'agent.invalid_manifest',
        message: expect.stringContaining('Unrecognized keys'),
        severity: 'error',
        agentId: 'agent_unsafe_mcp',
      }),
    ]);
  });
});
