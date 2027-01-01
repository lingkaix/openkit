import { type RenderOptions, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { expect, it } from 'vitest';
import { coreFailure } from './operation-failure';
import { leaveChange, leaveLabel, lookLabel } from './sent-change';

type User = ReturnType<typeof userEvent.setup>;
type Call = readonly unknown[];
// Reuse the original component tree, including its client and query cache.
export function renderForm(ui: ReactElement, options?: RenderOptions) {
  const view = render(ui, options);
  return {
    ...view,
    remountInSameSession() {
      view.rerender(null);
      view.rerender(ui);
    },
  };
}

type ClosedDialog = {
  notice: string;
  entry: string | RegExp;
  menu?: string;
};

async function checkClosedDialog(user: User, { notice, entry, menu }: ClosedDialog) {
  expect(await screen.findByText(notice)).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  for (const name of [lookLabel, leaveLabel]) {
    const action = screen.getByRole('button', { name });
    expect(action).toBeVisible();
    expect(action).toBeEnabled();
  }
  if (menu) {
    await user.click(await screen.findByRole('button', { name: menu }));
    expect(await screen.findByRole('menuitem', { name: entry })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    await user.keyboard('{Escape}');
  } else {
    expect(await screen.findByRole('button', { name: entry })).toBeDisabled();
  }
}

type Visit = {
  closedWhileHeld?: ClosedDialog;
  mounted: { remountInSameSession(): void };
  reopen?(): Promise<void>;
  fields(): HTMLElement[];
  empty?(): HTMLElement[];
  check?(): void;
};

export interface FormCheck {
  compare?: boolean;
  secretOnly?: boolean;
  id: string;
  operation: string;
  oneField?: boolean;
  open(
    user: User,
    oneField: boolean
  ): Promise<{
    visit?: Visit;
    newer?: {
      refresh(): Promise<void>;
      check(): void;
    };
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

export function checkForms(rows: FormCheck[], { revisit = false } = {}) {
  for (const { id, operation, open, oneField, secretOnly, compare } of rows) {
    const visits = 'lost reply and two page visits';
    const newer = 'lost reply with a newer version';
    const single = 'lost reply with one field changed';
    const endings = ['refusal', 'lost reply'];
    if (revisit && !secretOnly) endings.push(visits);
    if (compare && !oneField) endings.push(newer);
    if (oneField) endings.push(single);
    it.each(endings)(
      id + ' sends the visible fields after a %s (' + operation + ')',
      async (end) => {
        const user = userEvent.setup();
        const page = await open(user, end === single);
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
          return { id: sent.requestId, shown };
        }
        const first = await send(1);
        if (end === visits) {
          const visit = page.visit;
          if (!visit) throw Error('Missing page visit for ' + id);
          await screen.findByRole('button', { name: leaveLabel });
          for (const held of [true, false]) {
            visit.mounted.remountInSameSession();
            if (held && visit.closedWhileHeld) {
              await checkClosedDialog(user, visit.closedWhileHeld);
            } else {
              await visit.reopen?.();
              await waitFor(() => {
                expect(page.read()).toEqual(first.shown);
                visit.check?.();
                for (const field of visit.empty?.() ?? [])
                  expect((field as HTMLInputElement).value.length).toBe(0);
                const fields = visit.fields();
                expect(fields.length).toBeGreaterThan(0);
                for (const field of fields) {
                  expect(field).toBeVisible();
                  if (field.matches('[readonly],[aria-disabled=true]')) expect(held).toBe(true);
                  else if (held) expect(field).toBeDisabled();
                  else expect(field).toBeEnabled();
                }
              });
            }
            expect(page.calls).toHaveLength(1);
            if (held) await leaveChange(user);
          }
        } else {
          if (lost) await leaveChange(user);
          await page.after?.(lost);
          if (compare && (end === single || end === newer)) {
            if (!page.newer) throw Error('Missing newer version for ' + id);
            await page.newer.refresh();
            await user.click(
              await screen.findByRole('button', { name: 'Keep my draft on newer version' })
            );
            await waitFor(page.newer.check);
            expect(page.calls).toHaveLength(1);
          }
        }
        expect((await send(2)).id).not.toEqual(first.id);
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
    field,
    read: () => field().value,
  };
}
