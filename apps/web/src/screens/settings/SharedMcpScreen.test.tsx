import { describe, expect, it, vi } from 'vitest';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { surfaceById } from '../../app/surfaces';

describe('Shared MCP administration', () => {
  it('publishes the supported Server workflow in Settings Administration', () => {
    expect(surfaceById('shared-mcp')).toMatchObject({
      path: '/settings/shared-mcp',
      tier: 'A',
      nav: 'settings-admin',
    });
    expect(SURFACE_ELEMENTS['shared-mcp']).toBeTruthy();
  });
});
