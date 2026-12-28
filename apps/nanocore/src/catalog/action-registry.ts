import type { OperationInput } from '@openkit/app-api-schemas';
import type { ResourceCatalogDocument } from '@openkit/config-schema';
import {
  type ConnectorAction,
  ConnectorDeclarationSchema,
  type ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { canonicalJsonText } from '@openkit/protocol';
import { z } from 'zod';
import { compileConnectorDeclaration } from './connector-compiler.js';

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function invalid(message: string): never {
  throw new z.ZodError([{ code: 'custom', message, path: ['declaration'] }]);
}

/** Compilation never resolves a grant, touches a network or mutates the declaration supplied by the caller. */
function compileConnector(input: unknown) {
  const declaration = ConnectorDeclarationSchema.parse(input);
  const compiled = compileConnectorDeclaration(declaration);
  return freeze({
    digest: compiled.digest,
    declaration: compiled.declaration,
  });
}

/** Fresh scoped snapshots only. Policy and Vault eligibility are separate admission facts. */
function* connectorActions(
  catalog: ResourceCatalogDocument,
  scope: ResourceCatalogOwner,
  workspaceId: string
): Generator<ConnectorAction> {
  if (
    scope.kind !== catalog.scope ||
    (scope.kind === 'workspace' && scope.workspaceId !== workspaceId)
  )
    return;
  const group = catalog.connectors;
  if (!group) return;
  for (const entry of group.entries) {
    const binding = entry.binding;
    if (
      entry.removed ||
      !binding?.enabled ||
      !binding.connection.workspaceIds.includes(workspaceId)
    )
      continue;
    const selected = group.versions.find(
      (v) => v.entryId === entry.id && v.digest === entry.currentDigest
    );
    if (!selected) invalid('Missing selected connector version.');
    const { digest, declaration } = compileConnector(selected.declaration);
    if (digest !== entry.currentDigest) invalid('Connector content changed.');
    for (const action of declaration.actions) {
      yield freeze({
        kind: 'http-openapi' as const,
        key: {
          origin: 'connector' as const,
          scope: { ...scope },
          entryId: entry.id,
          actionId: action.id,
        },
        workspaceId,
        version: digest,
        bindingRevision: binding.revision,
        connection: structuredClone(binding.connection),
        dataClass: action.dataClass,
        authentication: declaration.authentication,
        connectionFields: declaration.connectionFields ?? [],
        action,
      });
    }
  }
}

function resolveConnectorAction(
  load: (scope: ResourceCatalogOwner) => ResourceCatalogDocument,
  pin: OperationInput<'action.describe'>
) {
  const { key } = pin;
  if (
    key.origin !== 'connector' ||
    (key.scope.kind === 'workspace' && key.scope.workspaceId !== pin.workspaceId)
  )
    return null;
  for (const candidate of connectorActions(load(key.scope), key.scope, pin.workspaceId)) {
    if (
      candidate.key.entryId === key.entryId &&
      candidate.key.actionId === key.actionId &&
      candidate.version === pin.version &&
      candidate.bindingRevision === pin.bindingRevision
    )
      return candidate;
  }
  return null;
}

/** Selection alone never retargets an admitted call. A changed binding or withdrawal stops it. */
function connectorStillBound(
  load: (scope: ResourceCatalogOwner) => ResourceCatalogDocument,
  pin: ConnectorAction
): boolean {
  const catalog = load(pin.key.scope);
  const entry = catalog.connectors?.entries.find((item) => item.id === pin.key.entryId);
  return (
    catalog.scope === pin.key.scope.kind &&
    !!entry &&
    !entry.removed &&
    entry.currentDigest === pin.version &&
    !!entry.binding?.enabled &&
    entry.binding.revision === pin.bindingRevision &&
    canonicalJsonText(entry.binding.connection) === canonicalJsonText(pin.connection)
  );
}

/** The scoped catalog binds these operations to its authoritative reader and publisher. */
export const actionRegistry = {
  compileConnector,
  connectorActions,
  resolveConnectorAction,
  connectorStillBound,
};
