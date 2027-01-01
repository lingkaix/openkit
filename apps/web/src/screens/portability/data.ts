import type { WorkspaceKindSchema } from '@openkit/protocol';
import { defineForm, readProjection } from '../../app/change-form';
import { type ChangeSnapshot, changeKey } from '../../app/sent-change';
import { useCurrentWorkspaceId, useWorkspaces } from '../chat/data';
import { settingsKeys } from '../settings/data';

/** Selected-Workspace identity used to scope one vault rebind. */
export type PortabilityRebindTarget = {
  workspaceId: string;
  referenceId: string;
};

/** Re-export selected-Workspace discovery for the Portability screen. */
export { useCurrentWorkspaceId, useWorkspaces };

/**
 * Encodes Vault material as UTF-8 bytes then Base64 for `materialBase64`.
 *
 * @param value Password-field text entered by the user.
 * @returns Schema-owned Base64 payload.
 */
export function encodeVaultMaterial(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    const chars = new Array<string>(end - offset);
    for (let index = offset; index < end; index++) {
      chars[index - offset] = String.fromCharCode(bytes[index]!);
    }
    binary += chars.join('');
  }
  return btoa(binary);
}

/**
 * Turns a vault reference status token into the product label used by this surface.
 *
 * @param status Server-owned reference status.
 * @returns Sentence-style label such as Unbound or Active.
 */
export function portabilityVaultStatusLabel(status: string): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

type WorkspaceKind = (typeof WorkspaceKindSchema.options)[number];

const PORTABILITY_ADMISSION_BY_WORKSPACE_KIND = {
  code: true,
  content: true,
  'personal-ops': true,
  research: true,
  operations: true,
  general: true,
  personal: true,
} as const satisfies Record<WorkspaceKind, boolean>;

/**
 * Returns whether selected-Workspace export and rebind apply to this Workspace kind.
 *
 * @param kind Closed Workspace kind from discovery.
 * @returns True when this kind is admitted for export and rebind.
 */
export function isPortabilityProjectKind(kind: WorkspaceKind): boolean {
  return PORTABILITY_ADMISSION_BY_WORKSPACE_KIND[kind] === true;
}

/**
 * Builds the same-origin archive GET href for one created export.
 *
 * @param workspaceId Source Workspace id; encoded as one path segment.
 * @param exportId Server-managed export handle; encoded as one path segment.
 * @returns Relative App API archive path.
 */
export function workspaceExportArchiveHref(workspaceId: string, exportId: string): string {
  return `/api/app/workspaces/${encodeURIComponent(workspaceId)}/exports/${encodeURIComponent(exportId)}/archive`;
}

export const exportWorkspace = defineForm<string, Record<string, never>, null>()({
  id: 'workspace.export',
  answerIsRead: true,
  operation: 'workspace.export',
  labels: {},
  identity: (id) => [id],
  things: (id) => [['workspace.export', id]],
  words: 'the Workspace was exported',
  input: (workspaceId) => ({ workspaceId }),
  // Export has no status read. Only the returned archive handle can start a download.
  refresh: async () => {},
});

export const rebindHome = (workspaceId: string) => changeKey('rebind', workspaceId);
const reference = ({ workspaceId, referenceId }: PortabilityRebindTarget) => [
  'vault.reference',
  workspaceId,
  referenceId,
];
export const rebindReference = defineForm<PortabilityRebindTarget, Record<string, never>, null>()({
  id: 'vault.reference-rebind',
  operation: 'vault.reference-rebind',
  labels: {},
  identity: reference,
  things: (t) => [reference(t)],
  words: (t) => 'a new Vault item was created from ' + t.referenceId,
  home: (t) => rebindHome(t.workspaceId),
  reference: (t) => t.referenceId,
  input: (t) => t,
  refresh: async (cache, t) => {
    const queryKey = settingsKeys.vault(t.workspaceId);
    // A late reply cannot start an inventory read in a Workspace we have left.
    if (!cache.getQueryCache().find({ queryKey, exact: true, type: 'active' }))
      throw new Error('Return to this Workspace to read the Vault.');
    return readProjection(cache, queryKey);
  },
});

export function exportWorkspaceError({ code, status }: ChangeSnapshot) {
  if (code === 'conflict')
    return 'Export is blocked by a conflict, pending input, or unresolved work.';
  if (status === 401 || status === 403) return 'Workspace export requires administrator authority.';
  if (code === 'workspace_access_denied') return 'Access denied for this workspace.';
  return "Couldn't export this workspace.";
}

export function rebindWorkspaceVaultError(code?: string) {
  switch (code) {
    case 'vault_reference_not_unbound':
      return 'This vault reference is not unbound.';
    case 'vault_reference_not_found':
      return 'This vault reference was not found.';
    case 'workspace_access_denied':
      return 'Access denied for this workspace.';
    case 'vault_backend_not_available':
      return 'The vault backend is not available.';
    case 'vault_storage_unavailable':
      return 'Vault storage is not configured.';
    default:
      return "Couldn't rebind this vault reference.";
  }
}
