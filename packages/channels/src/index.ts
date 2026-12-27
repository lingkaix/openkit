// Core composition needs the confirmed ends and ownership, not the files or program session state.
export { createChannelHost } from './host.js';
export type { InboxItem, InboxReader } from './inbox.js';
export type { Manage, ManagementCalls } from './management.js';
export {
  type Channel,
  type Connection,
  type DesktopPair,
  isProgramChannel,
  type ProgramChannel,
} from './records.js';
