/*
 * The tool servers that Core serves itself. Every other server of a package belongs to the team. A
 * storage operation needs the difference too, so nothing else is in this file.
 */
export const OPENKIT_WORK_MCP_ID = 'openkit-work';
export const OPENKIT_GENERATIVE_MCP_ID = 'openkit-generative';

/**
 * Tools of `openkit-generative` whose approved call also runs when its Turn is over, because an
 * Action adds an entry to its App and nothing to the Turn that asked for it (`action.call`).
 */
const GENERATIVE_TOOLS_WORKING_AFTER_TURN: ReadonlySet<string> = new Set(['action_call']);

/** Whether Core serves this tool server itself. */
export const isBuiltInToolServer = (serverId: string): boolean =>
  serverId === OPENKIT_WORK_MCP_ID || serverId === OPENKIT_GENERATIVE_MCP_ID;

/**
 * Whether an approved call of this Tool can run only while its raising Turn is still running.
 *
 * Every Tool of `openkit-work`, and every Tool of `openkit-generative` outside
 * `GENERATIVE_TOOLS_WORKING_AFTER_TURN`, belongs to the running Turn. A server of the team and
 * non-built-in action approvals run without it.
 */
export const toolCallNeedsRunningTurn = (
  serverId: string | null,
  toolName: string | null
): boolean => {
  if (serverId === OPENKIT_WORK_MCP_ID) return true;
  if (serverId === OPENKIT_GENERATIVE_MCP_ID)
    return toolName === null || !GENERATIVE_TOOLS_WORKING_AFTER_TURN.has(toolName);
  return false;
};
