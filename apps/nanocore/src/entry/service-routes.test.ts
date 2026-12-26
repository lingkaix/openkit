import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { AuthVariables } from '../auth/middleware.js';
import { registerServiceRoutes } from './service-routes.js';

describe('registerServiceRoutes', () => {
  it('answers 503 starting on /health and /api/health until modules have started, then 200 ok', async () => {
    let started = false;
    const app = new Hono<{ Variables: AuthVariables }>();
    registerServiceRoutes({ app, mode: 'local', started: () => started });

    for (const path of ['/health', '/api/health']) {
      const response = await app.request(path);
      expect(response.status, path).toBe(503);
      expect(await response.json(), path).toEqual({ status: 'starting', service: 'nanocore' });
    }

    started = true;

    for (const path of ['/health', '/api/health']) {
      const response = await app.request(path);
      expect(response.status, path).toBe(200);
      expect(await response.json(), path).toEqual({ status: 'ok', service: 'nanocore' });
    }
  });
});
