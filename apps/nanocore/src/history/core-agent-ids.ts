/*
 * Single owner home for the built-in Core agent identifiers shared by History, Turns,
 * Internal Core Roles, and Conversation admission.
 */

/** Stable attribution id for the Personal Assistant / Quick Chat internal role. */
export const QUICK_CHAT_AGENT_ID = 'quick-chat';

/** Stable attribution id for the Goal Coordinator internal role. */
export const GOAL_COORDINATOR_AGENT_ID = 'goal-coordinator';

/** Stable attribution id for the Knowledge Manager internal role. */
export const KNOWLEDGE_MANAGER_AGENT_ID = 'knowledge-manager';

/** Display names of the Core internal roles other than the Personal Assistant. */
export const CORE_AGENT_NAMES: ReadonlyMap<string, string> = new Map([
  [GOAL_COORDINATOR_AGENT_ID, 'Coordinator'],
  [KNOWLEDGE_MANAGER_AGENT_ID, 'Knowledge Manager'],
]);

/** Whether an agent id names one of the built-in Core internal roles. */
export function isCoreAgentId(agentId: string | null | undefined): boolean {
  return agentId != null && coreAgentDisplayName(agentId) !== undefined;
}

/** Human-readable display label for a built-in Core role id, or undefined for Workers. */
export function coreAgentDisplayName(agentId: string): string | undefined {
  if (agentId === QUICK_CHAT_AGENT_ID) return 'Assistant';
  return CORE_AGENT_NAMES.get(agentId);
}
