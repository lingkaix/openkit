import { type Channel, isProgramChannel } from './records.js';

/**
 * Returns sorted IDs of confirmed Channels attached to `workspaceId`:
 * confirmed ProgramChannels (`state !== 'waiting'`) targeting this Workspace's agent or naming it
 * in their inbox workspace list, and confirmed DesktopPairs bound to this Workspace.
 */
export function connectedChannelIdsForWorkspace(
  channels: readonly Channel[],
  workspaceId: string
): string[] {
  const ids: string[] = [];
  for (const channel of channels) {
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
