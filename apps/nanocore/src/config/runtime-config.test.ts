import {
  DEFAULT_NATIVE_LOG_MAX_BYTES,
  type OpenKitConfig,
  type WorkspaceConfig,
} from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { captureCoverageBindingFromOpenKitConfig } from './runtime-config.js';

describe('Capture Coverage scope resolution (#732)', () => {
  it('defaults on, inherits missing overrides and prefers the exact Workspace Task', () => {
    const server: OpenKitConfig = { schemaVersion: 1 };
    const workspace: WorkspaceConfig = {
      schemaVersion: 1,
      workspace: {
        name: 'Coverage',
        agents: [],
        internalRoles: [],
        assistant: { repositoryInspection: { enabled: false, excludedPaths: [] } },
        roots: [],
        policy: {
          workDataCapture: { value: 'off', tasks: { taskA: { value: 'on' } } },
        },
      },
    };
    expect(captureCoverageBindingFromOpenKitConfig(server)).toEqual({
      scope: 'server',
      value: 'on',
    });
    expect(captureCoverageBindingFromOpenKitConfig(server, workspace)).toEqual({
      scope: 'workspace',
      value: 'off',
    });
    expect(captureCoverageBindingFromOpenKitConfig(server, workspace, 'taskA')).toEqual({
      scope: 'task',
      value: 'on',
    });
    expect(captureCoverageBindingFromOpenKitConfig(server, workspace, 'taskB')).toEqual({
      scope: 'workspace',
      value: 'off',
    });
    expect(
      captureCoverageBindingFromOpenKitConfig({
        schemaVersion: 1,
        policy: {
          workDataCapture: { value: 'off', nativeLogMaxBytes: DEFAULT_NATIVE_LOG_MAX_BYTES },
        },
      })
    ).toEqual({ scope: 'server', value: 'off' });
  });
});
