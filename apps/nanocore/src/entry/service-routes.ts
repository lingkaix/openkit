import { MetaResponseSchema, PROTOCOL_VERSION } from '@openkit/protocol';
import type { Context, Hono } from 'hono';

import type { AuthVariables } from '../auth/middleware.js';
import type { CoreMode } from '../config/mode.js';

/** What this Core offers its clients, as protocol capability identifiers. */
export const CORE_CAPABILITIES: readonly string[] = [
  'core.approvals',
  'core.interrupt',
  'core.artifacts',
  'core.knowledge.edit',
  'core.questions',
  'core.stream.replay',
];

/** Registers the Core metadata and public health routes. */
export function registerServiceRoutes({
  app,
  mode,
  started,
}: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly mode: CoreMode;
  readonly started: () => boolean;
}): void {
  // This route is open to everybody, so a server deployment says nothing about itself here.
  app.get('/api/meta', (c) =>
    c.json(
      MetaResponseSchema.parse({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: mode === 'server' ? [] : CORE_CAPABILITIES,
        eventFamilies: [],
      })
    )
  );

  const health = (c: Context<{ Variables: AuthVariables }>) =>
    started()
      ? c.json({ status: 'ok', service: 'nanocore' })
      : c.json({ status: 'starting', service: 'nanocore' }, 503);
  app.get('/health', health);
  app.get('/api/health', health);
}
