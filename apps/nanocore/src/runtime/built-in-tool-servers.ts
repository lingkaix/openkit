/*
 * The tool servers that Core serves itself. Every other server of a package belongs to the team. A
 * storage operation needs the difference too, so nothing else is in this file.
 */
export const OPENKIT_WORK_MCP_ID = 'openkit-work';
export const OPENKIT_GENERATIVE_MCP_ID = 'openkit-generative';

/** Whether Core serves this tool server itself. */
export const isBuiltInToolServer = (serverId: string): boolean =>
  serverId === OPENKIT_WORK_MCP_ID || serverId === OPENKIT_GENERATIVE_MCP_ID;
