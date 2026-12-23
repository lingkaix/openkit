import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type NanoCoreHarness,
  removeDataRoot,
  seedLocalSmartSupply,
  startNanoCoreHarness,
} from './_lib/harness.js';

let harness: NanoCoreHarness | null = null;

afterEach(async () => {
  const current = harness;
  harness = null;

  if (current) {
    await current.stop();
    await removeDataRoot(current.dataRoot);
  }
});

describe('nanocore e2e agent readiness', () => {
  it('updates readiness when local agent configs change', async () => {
    harness = await startNanoCoreHarness();
    const dataRoot = harness.dataRoot;

    // A fresh root has no Provider credential, so no shipped Agent is launchable yet.
    let diagnostics = await readDiagnostics(harness.baseUrl);

    expect(diagnostics.agents).toContainEqual(
      expect.objectContaining({
        id: 'agent_codex_host',
        readiness: expect.objectContaining({ status: 'blocked' }),
      })
    );
    expect(diagnostics.agents).toContainEqual(
      expect.objectContaining({
        id: 'agent_opencode_server',
        readiness: expect.objectContaining({ status: 'blocked' }),
      })
    );

    await seedLocalSmartSupply(dataRoot);
    await harness.stop();
    harness = await startNanoCoreHarness({ dataRoot });
    diagnostics = await readDiagnostics(harness.baseUrl);

    expect(diagnostics.agents).toContainEqual(
      expect.objectContaining({
        id: 'agent_codex_host',
        readiness: expect.objectContaining({ status: 'ready' }),
      })
    );
    expect(diagnostics.agents).toContainEqual(
      expect.objectContaining({
        id: 'agent_opencode_server',
        readiness: expect.objectContaining({ status: 'ready' }),
      })
    );
    expect(diagnostics.agents).toContainEqual(
      expect.objectContaining({
        id: 'agent_deepseek',
        readiness: expect.objectContaining({ status: 'disabled' }),
      })
    );

    const manifestPath = join(dataRoot, 'config', 'agents', 'opencode-server.agent.jsonc');
    const manifest = readFileSync(manifestPath, 'utf8');
    rmSync(manifestPath);
    await harness.stop();
    harness = await startNanoCoreHarness({ dataRoot });
    diagnostics = await readDiagnostics(harness.baseUrl);

    expect(diagnostics.agents.map((agent) => agent.id)).not.toContain('agent_opencode_server');

    writeFileSync(manifestPath, manifest);
    await harness.stop();
    harness = await startNanoCoreHarness({ dataRoot });
    diagnostics = await readDiagnostics(harness.baseUrl);

    expect(diagnostics.agents).toContainEqual(
      expect.objectContaining({
        id: 'agent_opencode_server',
        readiness: expect.objectContaining({ status: 'ready' }),
      })
    );
  });
});

/**
 * Reads aggregate diagnostics for agent readiness assertions.
 */
async function readDiagnostics(
  baseUrl: string
): Promise<{ agents: Array<{ id: string; readiness: { status: string } }> }> {
  const response = await fetch(`${baseUrl}/api/app/operations/diagnostics.setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (!response.ok) {
    throw new Error(`diagnostics.setup failed with ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as {
    agents: Array<{ id: string; readiness: { status: string } }>;
  };
}
