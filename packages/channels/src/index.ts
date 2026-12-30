// Core composition needs the confirmed ends and ownership, not the files or program session state.
export type {
  DesktopCalls,
  DesktopDirection,
  DesktopEnd,
  DesktopMessageInput,
  DesktopMessageState,
  DesktopProblem,
  DesktopReceipt,
  PendingDesktopOffer,
} from './desktop.js';
export { createChannelHost } from './host.js';
export type { InboxItem, InboxReader } from './inbox.js';
export type { Manage, ManagementCalls } from './management.js';
export {
  type AgentMessage,
  type Channel,
  type Connection,
  type DesktopPair,
  isProgramChannel,
  type ProgramChannel,
} from './records.js';
export {
  connectedChannelIdsForWorkspace,
  readWorkspaceConnectedChannelIds,
} from './workspace-channels.js';
