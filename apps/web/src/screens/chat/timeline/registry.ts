import type { ItemType } from '@openkit/protocol';
import type { VoiceCategory } from './types';

/** Presentation only. The wire contract decides which items belong in the step list. */
export const itemVoice = {
  'user-message': 'human',
  'assistant-message': 'claim',
  plan: 'claim',
  reasoning: 'process',
  'context-summary': 'derived',
  'knowledge-injection': 'fact',
  'tool-call': 'process',
  'command-execution': 'process',
  'file-change': 'process',
  'artifact-reference': 'output',
  'approval-request': 'decision',
  'approval-decision': 'decision',
  'user-input-request': 'decision',
  'user-input-response': 'decision',
  'agent-handoff': 'fact',
  status: 'fact',
  'generative-ui-reference': 'output',
} as const satisfies Record<ItemType, VoiceCategory>;
