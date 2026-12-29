import { afterEach, describe, expect, it } from 'vitest';
import {
  applyStandingConfig,
  type NanoCoreHarness,
  readStandingConfig,
  removeDataRoot,
  seedLocalSmartSupply,
  serverConfigKey,
  startNanoCoreHarness,
} from './_lib/harness.js';

let harness: NanoCoreHarness | null = null;
const openCodeKey = serverConfigKey('agent', 'agent_opencode_server');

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

    await seedLocalSmartSupply(harness);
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
    const openCode = await readStandingConfig(harness, openCodeKey);
    if (!openCode.document) throw new Error('Expected the shipped OpenCode Agent configuration.');
    await applyStandingConfig(
      harness,
      openCodeKey,
      null,
      openCode,
      'Remove the OpenCode Agent from the e2e fixture.',
      undefined,
      true
    );
    await harness.stop();
    harness = await startNanoCoreHarness({ dataRoot });
    diagnostics = await readDiagnostics(harness.baseUrl);

    expect(diagnostics.agents.map((agent) => agent.id)).not.toContain('agent_opencode_server');

    const removed = await readStandingConfig(harness, openCodeKey);
    await applyStandingConfig(
      harness,
      openCodeKey,
      openCode.document,
      removed,
      'Restore the OpenCode Agent to the e2e fixture.'
    );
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
