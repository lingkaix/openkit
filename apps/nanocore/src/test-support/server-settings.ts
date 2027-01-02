import { allocateEntityId } from '@openkit/protocol';
import { serverRuntimeKindDescriptor } from '../config/config-kind-descriptors.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import type { StorageWriteTx } from '../storage/control-store.js';

const key = {
  scopeKind: 'server',
  ownerId: 'server',
  kind: 'server.runtime',
  instanceId: 'default',
} as const;

/**
 * Stores the settings of the Server, as the first start of a Core does in the same write as its other
 * defaults. A fixture that stores any configuration or Policy of the Server without them is damaged for Core.
 */
export function storeServerSettingsInTx(
  tx: StorageWriteTx,
  settings: { readonly nanohost?: { readonly maxActiveTurnsPerSandbox: number } } = {}
): void {
  initializeConfigRevisionInTx(tx, serverRuntimeKindDescriptor, {
    key,
    origin: 'shipped-defaults',
    document: serverRuntimeKindDescriptor.parseDocument({ schemaVersion: 1, ...settings }, key)
      .document,
    auditEventId: allocateEntityId('aud'),
    publishedAt: '2026-01-01T00:00:00.000Z',
    targetGeneration: '1',
  });
}
