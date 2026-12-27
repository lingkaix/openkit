import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { submissionIdOf } from '../runtime/submission-mark.js';
import { submittedInput } from './turn-commands.js';

const SUBMISSION = { launchId: allocateEntityId('launch'), leaseId: 'attempt-1' };
const WORDS = 'Write the summary of the quarter.';

function input(outcomesDigest: string | null = null): string {
  return submittedInput({ itemId: 'item-1', text: WORDS, outcomesDigest }, SUBMISSION);
}

it('without a mark the text ends with the words of the person, unchanged, and the facts stand before them', () => {
  const text = input();
  expect(text.endsWith(WORDS)).toBe(true);
  const facts = text.indexOf('Information about the place of this work');
  const request = text.indexOf('The request of the person:');
  expect(facts).toBeGreaterThanOrEqual(0);
  expect(request).toBeGreaterThan(facts);
  expect(text.indexOf(WORDS)).toBe(request + 'The request of the person:\n'.length);
});

it('with a mark the last thing in the text is exactly the submission mark, after the unchanged words of the person', () => {
  const text = input('digest-of-outcomes');
  expect(text.endsWith(`OpenKit submission ${submissionIdOf('attempt-1')}`)).toBe(true);
  const words = text.indexOf(WORDS);
  expect(words).toBeGreaterThanOrEqual(0);
  expect(text.indexOf('OpenKit submission ')).toBeGreaterThan(words + WORDS.length);
});
