/**
 * Agents that this process runs itself. Their Turns live only as long as it does; a scheduler or a
 * Worker recovery must leave them alone.
 */
export const ASSISTANT_AGENT_IDS = [
  'assistant',
  'administration',
  'quick-chat',
  'knowledge-manager',
  'security-investigation',
  'goal-coordinator',
  'goal-orchestrator',
] as const;
