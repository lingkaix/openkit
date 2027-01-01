import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { coreFailure } from './operation-failure';
import { leaveChange } from './sent-change';

type User = ReturnType<typeof userEvent.setup>;
type Call = readonly unknown[];
export interface FormCheck {
  id: string;
  operation: string;
  oneField?: boolean;
  open(
    user: User,
    oneField: boolean
  ): Promise<{
    calls: readonly Call[];
    reject(error: Error): void;
    fill(pass: 1 | 2): Promise<void>;
    read(): object;
    press(): Promise<void>;
    after?(lost: boolean): Promise<void>;
    request?(call: Call): { input: unknown; requestId: unknown };
  }>;
}

function request([input, options]: Call) {
  if (options) return { input, requestId: (options as { requestId: string }).requestId };
  const { requestId, ...body } = input as Record<string, unknown>;
  return { input: body, requestId };
}

export function checkForms(rows: FormCheck[]) {
  for (const { id, operation, open, oneField } of rows) {
    const endings = ['refusal', 'lost reply'];
    if (oneField) endings.push('lost reply with one field changed');
    it.each(endings)(
      id + ' sends the visible fields after a %s (' + operation + ')',
      async (end) => {
        const user = userEvent.setup();
        const page = await open(user, end.includes('one field'));
        const read = page.request ?? request;
        const lost = end !== 'refusal';
        page.reject(
          lost
            ? new TypeError('Failed to fetch')
            : await coreFailure(403, 'forbidden', 'Access denied.')
        );
        async function send(pass: 1 | 2) {
          await page.fill(pass);
          const shown = page.read();
          await page.press();
          await waitFor(() => expect(page.calls.length).toBe(pass));
          const sent = read(page.calls[pass - 1]!);
          expect(sent.requestId).toEqual(expect.any(String));
          expect(sent.input).toEqual(shown);
          return sent.requestId;
        }
        const first = await send(1);
        if (lost) await leaveChange(user);
        await page.after?.(lost);
        expect(await send(2)).not.toEqual(first);
        expect(page.calls.length).toBe(2);
      }
    );
  }
}

export function textField(user: User, label: string) {
  const field = () => screen.getByLabelText(label) as HTMLInputElement;
  return {
    async fill(value: string) {
      await waitFor(() => expect(field()).toBeEnabled());
      await user.clear(field());
      await user.type(field(), value);
      expect(field()).toHaveValue(value);
    },
    read: () => field().value,
  };
}
