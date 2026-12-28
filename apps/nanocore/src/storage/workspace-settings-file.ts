import { join } from 'node:path';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import {
  assertCanonicalDirectory,
  readCanonicalTextFile,
  syncCanonicalDirectory,
  writeCanonicalFileAtomic,
} from '@openkit/storage';
import { parseJsoncObject } from '../config/jsonc.js';

/** The settings that Core itself changes. A person writes every other one. */
export interface WorkspaceSettingsEdit {
  readonly name?: string | undefined;
  readonly channels?: 'on' | 'off' | undefined;
}

/** Reads the settings file below one Workspace root, live or in a private copy. */
export function readWorkspaceSettings(root: string) {
  const directory = join(root, 'config');
  assertCanonicalDirectory(directory);
  const path = join(directory, 'workspace.jsonc');
  const text = readCanonicalTextFile(path);
  const config = WorkspaceConfigSchema.parse(parseJsoncObject(text, path));
  return { directory, path, text, config };
}

/** Changes only the named settings of the text that was read, durably. Returns whether it changed. */
export function editWorkspaceSettings(
  { directory, path, config }: ReturnType<typeof readWorkspaceSettings>,
  edit: WorkspaceSettingsEdit
): boolean {
  const { name = config.workspace.name, channels: choice } = edit;
  const { channels: stored, ...workspace } = config.workspace;
  const channels = choice ? (choice === 'off' ? choice : undefined) : stored;
  if (name === workspace.name && channels === stored) return false;
  const next = WorkspaceConfigSchema.parse({
    ...config,
    workspace: { ...workspace, name, ...(channels ? { channels } : {}) },
  });
  const text = `${JSON.stringify(next, null, 2)}\n`;
  writeCanonicalFileAtomic(path, text, Buffer.byteLength(text), undefined, undefined, 'replace');
  syncCanonicalDirectory(directory);
  return true;
}

/**
 * What the settings below one Workspace root say about Channels. A refusal counts as soon as it can be
 * read, also when something else in the file is wrong. `unreadable` includes a missing file, because
 * it can have held one.
 */
export function storedChannels(root: string): 'on' | 'off' | 'unreadable' {
  try {
    const directory = join(root, 'config');
    assertCanonicalDirectory(directory);
    const path = join(directory, 'workspace.jsonc');
    const settings = parseJsoncObject(readCanonicalTextFile(path), path);
    const { workspace } = settings as { readonly workspace?: { readonly channels?: unknown } };
    if (workspace?.channels === 'off') return 'off';
    WorkspaceConfigSchema.parse(settings);
    return 'on';
  } catch {
    return 'unreadable';
  }
}
