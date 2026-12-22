import type { Item } from '@openkit/protocol';

/** The kinds of Item that name another record. */
export const THREAD_ITEM_SOURCE_TYPES: readonly Item['type'][] = [
  'artifact-reference',
  'knowledge-injection',
  'generative-ui-reference',
];

/** Tells whether an Item names another record, whose own audience can be narrower than the Thread's. */
export function isThreadItemSourceType(type: Item['type']): boolean {
  return THREAD_ITEM_SOURCE_TYPES.includes(type);
}

/** Selects the body's recorded text field; structured bodies retain their complete JSON through the body owner. */
export function itemBodyText(item: Item): {
  text: string;
  field: 'text' | 'output' | 'result' | 'content' | 'json';
  side: 'head' | 'tail';
} {
  if (item.type === 'command-execution')
    return { text: item.output, field: 'output', side: 'tail' };
  if ('text' in item) return { text: item.text, field: 'text', side: 'head' };
  if (item.type === 'tool-call' && item.result !== null)
    return { text: item.result, field: 'result', side: 'tail' };
  if (item.type === 'reasoning')
    return { text: item.content.join('\n'), field: 'content', side: 'head' };
  return { text: JSON.stringify(item), field: 'json', side: 'head' };
}
