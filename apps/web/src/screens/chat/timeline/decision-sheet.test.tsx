import { ItemSchema } from '@openkit/protocol';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { INLINE_OUTPUT_BYTE_CAP } from '../../../primitives/inline-output';
import { plainApprovalEffect } from '../approval-effect';
import { DecisionRowSheet, DecisionSheet } from './decision-sheet';
import { TimelineNowProvider } from './time';

const NOW = Date.parse('2026-11-08T12:00:00.000Z');

const question = ItemSchema.parse({
  id: 'it_00000000-0000-722b-8b9c-ef21b6ead700',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
  type: 'user-input-request',
  status: 'completed',
  responsibleUserId: 'usr_00000000-0000-7609-aed5-db4b5c95e76c',
  userInputRequestId: 'uir1',
  prompt: 'Which date format should exports use?',
  questions: [
    {
      id: 'tone',
      header: 'Tone',
      question: 'Which date format should exports use?',
      options: null,
      isOther: false,
      isSecret: false,
    },
  ],
  createdAt: '2026-11-08T12:00:30.000Z',
  completedAt: '2026-11-08T12:00:30.000Z',
});

const approval = ItemSchema.parse({
  id: 'it_00000000-0000-7570-9913-dd37f2bda2fe',
  owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0' },
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
  type: 'approval-request',
  status: 'completed',
  approvalRequestId: 'ap1',
  title: 'Publish the weekly summary',
  description: 'Post it once.',
  kind: 'permission',
  createdAt: '2026-07-21T00:00:02.000Z',
  completedAt: '2026-07-21T00:00:02.000Z',
});

describe('decision sheet', () => {
  it.each([true, false])(
    'preserves the exact key and parent of a nested approval value, inline=%s',
    (inline) => {
      if (approval.type !== 'approval-request') throw new Error('expected an approval');
      const decision = (inside: boolean) => {
        const four = inside
          ? { group: { recipient: 'A', send: true } }
          : { group: { recipient: 'A' }, send: true };
        const detail = JSON.stringify({
          channel: 'lower',
          Channel: 'upper',
          '': 'empty key',
          '""': 'quoted key',
          arguments: { one: { two: { three: { four } } } },
        });
        return (
          <DecisionSheet
            inline={inline}
            item={approval}
            actor="Worker"
            blocking
            effect={plainApprovalEffect({ status: 'available', summary: 'Send', detail })}
            more={0}
            onClose={() => {}}
          />
        );
      };
      const view = render(decision(true));
      const value = (name: string) => screen.getByText(name).closest('dt')?.nextElementSibling;
      expect(value('channel')).toHaveTextContent('lower');
      expect(value('Channel')).toHaveTextContent('upper');
      expect(value('""')).toHaveTextContent('empty key');
      expect(value(JSON.stringify('""'))).toHaveTextContent('quoted key');
      expect(value('group')).toContainElement(screen.getByText('send'));
      view.rerender(decision(false));
      expect(value('group')).not.toContainElement(screen.getByText('send'));
      expect(value('four')).toContainElement(screen.getByText('send'));
    }
  );

  it('shows both stored prompts without an answer form when their IDs coincide', () => {
    if (question.type !== 'user-input-request') throw new Error('expected a question');
    const item = {
      ...question,
      questions: [
        ...question.questions,
        ...question.questions.map((field) => ({
          ...field,
          question: 'Which delimiter should exports use?',
        })),
      ],
    };
    render(
      <TimelineNowProvider now={NOW}>
        <DecisionSheet
          item={item}
          actor="Worker"
          blocking={false}
          effect={null}
          more={0}
          onSubmitAnswers={() => {}}
          onClose={() => {}}
        />
      </TimelineNowProvider>
    );
    expect(screen.getByText('Which date format should exports use?')).toBeInTheDocument();
    expect(screen.getByText('Which delimiter should exports use?')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
  });

  it('collects a question whose ID is constructor only after the person answers it', async () => {
    if (question.type !== 'user-input-request') throw new Error('expected a question');
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const item = {
      ...question,
      questions: question.questions.map((field) => ({ ...field, id: 'constructor' })),
    };
    render(
      <TimelineNowProvider now={NOW}>
        <DecisionSheet
          item={item}
          actor="Worker"
          blocking={false}
          effect={null}
          more={0}
          onSubmitAnswers={onSubmit}
          onClose={() => {}}
        />
      </TimelineNowProvider>
    );
    const submit = screen.getByRole('button', { name: 'Submit answers' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByRole('textbox'), 'ISO');
    await user.click(submit);
    expect(onSubmit).toHaveBeenCalledWith(item.userInputRequestId, { constructor: ['ISO'] });
  });

  it('shows a question once and puts the answer field under it', () => {
    if (question.type !== 'user-input-request') throw new Error('expected a question');
    render(
      <TimelineNowProvider now={NOW}>
        <DecisionSheet
          item={question}
          actor="Worker"
          blocking={false}
          effect={null}
          more={0}
          onSubmitAnswers={() => {}}
          onClose={() => {}}
        />
      </TimelineNowProvider>
    );
    expect(screen.getAllByText('Which date format should exports use?')).toHaveLength(1);
    const field = screen.getByRole('textbox', { name: 'Tone' });
    const body = document.querySelector('[data-decision-body]');
    const footer = document.querySelector('[data-decision-footer]');
    expect(body).toContainElement(field);
    expect(footer).not.toContainElement(field);
    const questionText = screen.getByText('Which date format should exports use?');
    expect(questionText.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Submit answers' }));
    expect(footer?.parentElement?.className).toContain('min-h-[40%]');
    expect(screen.getByText('0 s ago')).toBeInTheDocument();
    expect(screen.queryByText(/Nov/)).not.toBeInTheDocument();
  });

  it('withholds an over-cap exact effect and keeps Approve disabled', () => {
    if (approval.type !== 'approval-request') throw new Error('expected an approval');
    const large = 'x'.repeat(INLINE_OUTPUT_BYTE_CAP + 1);
    render(
      <DecisionSheet
        item={approval}
        actor="Worker"
        blocking={false}
        effect={{
          summary: '',
          notice: null,
          text: large,
          fields: [{ position: 0, label: 'message', depth: 0, value: large }],
        }}
        more={0}
        onClose={() => {}}
      />
    );
    expect(screen.queryByText(large)).not.toBeInTheDocument();
    expect(screen.getByText(/Exact effect unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('shows an attention row when its request is not loaded', () => {
    render(
      <TimelineNowProvider now={NOW}>
        <DecisionRowSheet
          title="Choose a date format for exports"
          createdAt="2026-11-08T11:00:00.000Z"
          blocking
          more={1}
          onNext={() => {}}
          onClose={() => {}}
        />
      </TimelineNowProvider>
    );
    expect(screen.getByText('Choose a date format for exports')).toBeInTheDocument();
    expect(screen.getByText('Work is waiting')).toBeInTheDocument();
    expect(screen.getByText('1 h ago')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next decision (1 more) ›' })).toBeInTheDocument();
  });
});
