import { ListHumanAttentionResponseSchema, type TimelineItem } from '@openkit/app-api-schemas';
import { ItemSchema } from '@openkit/protocol';
import { screen, waitFor } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { expect } from 'vitest';
import {
  AT,
  client,
  EARLY,
  note,
  page,
  RECENT,
  run,
  THREAD,
  TURN,
  USER,
  WS,
} from './__fixtures__/tw9verify';

export const SHORTCUT_EARLIER_TURN = 'tu_00000000-0000-7000-8000-000000000011';
export const SHORTCUT_QUESTION_ITEM = 'it_00000000-0000-7000-8000-000000000010';

export class ShortcutStubObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function shortcutQuestion(): TimelineItem {
  const value = ItemSchema.parse({
    id: SHORTCUT_QUESTION_ITEM,
    owner: { kind: 'workspace', workspaceId: WS },
    threadId: THREAD,
    turnId: TURN,
    type: 'user-input-request',
    status: 'completed',
    responsibleUserId: USER,
    userInputRequestId: 'q-open',
    prompt: 'Which date format should the export use?',
    questions: [
      {
        id: 'format',
        header: 'Format',
        question: 'Which date format should the export use?',
        options: null,
        isOther: false,
        isSecret: false,
      },
    ],
    createdAt: AT,
    completedAt: AT,
  });
  return {
    id: value.id,
    turnId: value.turnId,
    type: value.type,
    placement: 'narrative',
    status: value.status,
    createdAt: value.createdAt,
    completedAt: value.completedAt,
    actor: null,
    detail: { kind: 'complete', value },
    steer: null,
  };
}

export function shortcutDecisionRow() {
  return ListHumanAttentionResponseSchema.parse({
    items: [
      {
        id: 'question:q-open',
        kind: 'question',
        workspaceId: WS,
        threadId: THREAD,
        turnId: TURN,
        itemId: SHORTCUT_QUESTION_ITEM,
        title: 'Which date format should the export use?',
        summary: 'Answer the question on its pending request.',
        severity: 'needs_input',
        createdAt: AT,
        ageSeconds: 30,
        blocking: true,
        questionSummary: null,
        origin: {
          startedBy: { kind: 'user', id: USER },
          startedAt: AT,
          viewerStartedRun: true,
          viewerCausedHandoff: false,
        },
        source: {
          type: 'protocol_item',
          itemType: 'user-input-request',
          workspaceId: WS,
          threadId: THREAD,
          turnId: TURN,
          itemId: SHORTCUT_QUESTION_ITEM,
        },
        actions: [],
      },
    ],
  }).items[0]!;
}

/** Populated catch-up fixture shared by the shortcut contract and review probes. */
export function shortcutPage() {
  const first = run([note('Earlier note', EARLY, SHORTCUT_EARLIER_TURN)], SHORTCUT_EARLIER_TURN, 1);
  const latest = run([note('Latest answer', RECENT, TURN), shortcutQuestion()], TURN, 2);
  const value = page([first, latest]);
  value.anchor = { turnId: TURN, itemId: RECENT };
  value.catchUpAnchor = { turnId: SHORTCUT_EARLIER_TURN, itemId: EARLY };
  return value;
}

export function shortcutApi() {
  const timeline = shortcutPage();
  return client({
    'thread.timeline': async () => timeline,
    'attention.list': async () => ({ items: [shortcutDecisionRow()] }),
  });
}

export async function shortcutChord(user: ReturnType<typeof userEvent.setup>, digit: string) {
  await user.keyboard(`{Control>}{Shift>}${digit}{/Shift}{/Control}`);
}

export async function settleShortcutTimeline() {
  await screen.findByText('Latest answer');
  await waitFor(() =>
    expect(document.getElementById(`timeline-item-${SHORTCUT_QUESTION_ITEM}`)).not.toBeNull()
  );
}
