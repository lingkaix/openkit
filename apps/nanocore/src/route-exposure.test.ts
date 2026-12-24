import { NON_API_EXPOSURE_DEFINITIONS } from '@openkit/app-api-schemas';
import { expect, it } from 'vitest';
import { requireServedRoutes } from './route-exposure.js';

const served = Object.keys(NON_API_EXPOSURE_DEFINITIONS).map((route) => {
  const [method = '', path = ''] = route.split(' ');
  return { method, path };
});

it('stops the start of Core for a route without an owner, and for an owner without a route', () => {
  const operation = { method: 'POST', path: '/api/app/operations/workspace.list' };
  requireServedRoutes([...served, operation], []);
  expect(() => requireServedRoutes([...served, { method: 'GET', path: '/api/new' }], [])).toThrow(
    'GET /api/new'
  );
  const withoutTools = served.filter(({ path }) => path !== '/capabilities/mcp/:serverId');
  expect(() => requireServedRoutes(withoutTools, [])).toThrow('POST /capabilities/mcp/:serverId');
});
