import { describe, expect, it, vi } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import { createAdministrationEnvironmentCandidateTools } from './environment-tools.js';

const actor = { kind: 'local', userId: 'usr_00000000-0000-768a-8658-44c33d82c1f5' } as const;

/** Contract: a typed safe preparation failure reaches the Tool caller with its real code,
 * never collapsed into the generic worker_environment_failed. The Tool result is the
 * agent-visible seam; the message must stay the error's designed safe sentence. */
describe('administration environment Tool failure codes', () => {
  it('returns worker_release_incompatible for an incompatible Worker release', async () => {
    const prepare = vi.fn(async () => {
      throw Object.assign(
        new Error('private build host detail /var/lib/openkit source-build-identity.json'),
        { code: 'worker_release_incompatible' }
      );
    });
    const [tool] = createAdministrationEnvironmentCandidateTools({
      actor,
      administrationThreadId: testEntityId('th', 'thread_admin'),
      administrationTurnId: 'tu_00000000-0000-7e13-bcb6-acb21b36a45c',
      prepare,
    });
    const result = await tool.execute(
      {
        configuration: {
          expectedRevision: `sha256:${'a'.repeat(64)}`,
          targetGeneration: `sha256:${'b'.repeat(64)}`,
          dependencies: [],
        },
        declaration: {
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: 'registry.example.com/openkit/worker:release-witness',
        },
        replaceNow: null,
        target: { agentId: 'agent_codex_host', kind: 'agent' },
      },
      { callId: 'call_release', toolOccurrence: 1, signal: new AbortController().signal }
    );
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain('worker_release_incompatible');
    expect(text).not.toContain('worker_environment_failed');
    expect(text).not.toContain('/var/lib/openkit');
    expect(text).not.toContain('source-build-identity');
  });
});
