import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { assertCanonicalDirectory, readCanonicalFile } from '@openkit/storage';
import { type Configuration, ConfigurationSchema, isProgramChannel } from './records.js';

const decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Returns sorted IDs of confirmed Channels attached to `workspaceId`:
 * confirmed ProgramChannels (`state !== 'waiting'`) targeting this Workspace's agent or naming it
 * in their inbox workspace list, and confirmed DesktopPairs bound to this Workspace.
 */
export function connectedChannelIdsForWorkspace(
  configuration: Configuration,
  workspaceId: string
): string[] {
  const ids: string[] = [];
  for (const channel of configuration.channels) {
    if (isProgramChannel(channel)) {
      if (channel.state === 'waiting') continue;
      const inside = channel.ends[1];
      if (
        (inside.kind === 'agent' && inside.workspace === workspaceId) ||
        (inside.kind === 'inbox' &&
          inside.workspaces !== null &&
          inside.workspaces.includes(workspaceId))
      ) {
        ids.push(channel.id);
      }
    } else if (channel.ends[0].workspace === workspaceId) {
      ids.push(channel.id);
    }
  }
  return ids.sort();
}

/**
 * Read-only atomic snapshot of connected Channel IDs for one Workspace from `channels.json`.
 * Returns `[]` only when the Channels extension directory or files do not exist yet; throws when
 * configuration is missing beside existing history or unreadable so callers fail closed.
 */
export function readWorkspaceConnectedChannelIds(dataRoot: string, workspaceId: string): string[] {
  const directory = join(dataRoot, 'server', 'extensions', 'channels');
  if (!lstatSync(directory, { throwIfNoEntry: false })) return [];
  assertCanonicalDirectory(directory);
  const configPath = join(directory, 'channels.json');
  const historyPath = join(directory, 'messages.jsonl');
  const configExists = lstatSync(configPath, { throwIfNoEntry: false });
  const historyExists = lstatSync(historyPath, { throwIfNoEntry: false });
  if (!configExists && !historyExists) return [];
  if (!configExists) throw new Error('Channel configuration unavailable');
  try {
    const configuration = ConfigurationSchema.parse(
      JSON.parse(decoder.decode(readCanonicalFile(configPath)))
    );
    return connectedChannelIdsForWorkspace(configuration, workspaceId);
  } catch {
    throw new Error('Channel configuration unavailable');
  }
}
