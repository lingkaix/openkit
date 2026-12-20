// Contract: docs/core/sandbox.md: changing encoded-slash network authority produces a
// distinct physical Sandbox session identity without mutating an existing package.
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  WorkerSandboxAccessSchema,
} from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { admitSupplyResident } from '../test-support/worker-supply-resident.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';

describe('worker sandbox encoded-slash identity planning', () => {
  it('plans a new physical Sandbox identity when encoded-slash authority changes', async () => {
    const f = await admitSupplyResident('encoding_identity');
    try {
      const packageFor = async (allowEncodedSlash?: boolean) => {
        const base = await resolveAgentEnvironmentPackage({
          coreDb: f.coreDb,
          backend: { kind: 'openshell' },
          agentSetup: createTestAgentSetup({
            network: WorkerSandboxAccessSchema.parse({
              network: [
                {
                  id: 'package-read',
                  host: 'packages.example.com',
                  port: 443,
                  protocol: 'rest',
                  access: 'read-only',
                  purpose: 'Read packages.',
                  binaries: ['/usr/local/bin/node'],
                  ...(allowEncodedSlash === undefined ? {} : { allowEncodedSlash }),
                },
              ],
            }).network,
          }),
          captureCoverage: { scope: 'server', value: 'off' },
          createdAt: f.environmentPackage.createdAt,
          launchId: f.environmentPackage.scope.launchId,
          requestId: f.environmentPackage.scope.requestId,
          triggerActor: f.environmentPackage.scope.triggerActor,
          turn: {
            completedAt: null,
            configVersion: null,
            durationMs: null,
            error: null,
            id: f.environmentPackage.scope.turnId,
            items: [],
            startedAt: f.environmentPackage.createdAt,
            status: 'running',
            threadId: f.environmentPackage.scope.threadId,
            triggerActor: f.environmentPackage.scope.triggerActor,
            owner: { kind: 'workspace', workspaceId: f.environmentPackage.scope.workspaceId },
          },
          turnInput: 'Compare encoded-slash identity',
          workspaceCwd: '/workspace',
          workspaceRoots: [],
        });
        delete base.runtime.environment;
        return AgentEnvironmentPackageSchema.parse({
          ...base,
          snapshotId: 'snapshot_encoding_comparison',
        });
      };
      const omitted = await packageFor();
      const before = JSON.stringify(omitted);
      const nativeIdentity = async (pkg: AgentEnvironmentPackage) =>
        (await f.backend.planSession(pkg)).backendSessionId;
      expect(await nativeIdentity(await packageFor(true))).not.toBe(
        await nativeIdentity(await packageFor(false))
      );
      expect(await nativeIdentity(await packageFor(true))).not.toBe(await nativeIdentity(omitted));
      expect(JSON.stringify(omitted)).toBe(before);
    } finally {
      await f.cleanup();
    }
  });
});
