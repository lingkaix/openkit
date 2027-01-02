import { onlineManager } from '@tanstack/react-query';
import { act, type RenderOptions, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { expect, it } from 'vitest';
import { deferred } from './deferred';
import { coreFailure } from './operation-failure';
import { holdDeadline, leaveChange, leaveLabel, lookLabel } from './sent-change';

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
    write: {
      getMockImplementation(): any;
      mockImplementationOnce(answer: (...input: any[]) => any): unknown;
      mockRejectedValueOnce(error: unknown): unknown;
    };
    /** The refusal this page explains by itself. */
    refusal?: Error;
    /** What this page says in its own words while a saved change cannot be read. */
    ownNotice?: string;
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

/** An open dialog covers the page: what the person can do about the unanswered change stands inside it. */
async function expectReachable() {
  const leave = await screen.findByRole('button', { name: leaveLabel });
  const dialog = screen.queryByRole('dialog');
  // A-web-late-answer-P2
  if (dialog) expect(dialog).toContainElement(leave);
}

async function expectOneLateNotice(own?: string) {
  await waitFor(() => expect(lateNotices(own)).toHaveLength(1));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  const notices = lateNotices(own);
  expect(notices).toHaveLength(1);
  // A change that locks a field of an open dialog is explained inside that dialog.
  const dialog = screen.queryByRole('dialog');
  if (dialog?.querySelector(':is(input,textarea,select):is(:disabled,[readonly])'))
    expect(dialog).toContainElement(notices[0]!);
  expect(within(notices[0]!).getByRole('button', { hidden: true })).toBeEnabled();
}

/** What the page says about a change that was saved after the person had left it. */
function lateNotices(own?: string) {
  return screen
    .queryAllByText((text) => text === own || lateSave.test(text))
    .map((text) => text.closest<HTMLElement>('[role="alert"],[role="status"]'))
    .filter((notice) => notice !== null);
}

const lateSave = /^(The earlier change was saved|Saved)\./;

/**
 * The dialog of the change is closed: the place it was opened from explains the unanswered change
 * once, offers the way on, and says once when the change is saved after all. That place is the
 * page, or the named navigation drawer that is still open over it.
 */
export async function expectOpenerExplains(
  user: User,
  change: {
    notice: string;
    left: boolean;
    save(): void;
    /** What the place says once the change is saved. */
    saved?: RegExp;
    drawer?: string;
  }
) {
  const reachable = (shown: HTMLElement[]) => {
    expect(shown).toHaveLength(1);
    if (change.drawer)
      expect(screen.getByRole('dialog', { name: change.drawer })).toContainElement(shown[0]!);
    else expect(screen.queryByRole('dialog')).toBeNull();
  };
  reachable(await screen.findAllByText(change.notice));
  const leave = screen.getByRole('button', { name: /^(Leave it|Back to draft)$/ });
  expect(leave).toBeVisible();
  expect(leave).toBeEnabled();
  if (change.left) {
    await user.click(leave);
    await waitFor(() => expect(screen.queryByText(change.notice)).toBeNull());
  }
  await act(async () => change.save());
  const saved = change.saved ?? lateSave;
  reachable(await screen.findAllByText(saved));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  reachable(screen.getAllByText(saved));
  expect(screen.queryByText(change.notice)).toBeNull();
}

export function checkForms(rows: FormCheck[], { revisit = false } = {}) {
  for (const { id, operation, open, oneField, secretOnly, compare } of rows) {
    const visits = 'lost reply and two page visits';
    const newer = 'lost reply with a newer version';
    const single = 'lost reply with one field changed';
    const left = 'late save';
    const beside = 'late save and the refusal of the next press';
    const endings = ['refusal', 'lost reply', left, beside];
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
        const late = end === left || end === beside;
        const refusal = page.refusal ?? (await coreFailure(403, 'forbidden', 'Access denied.'));
        const saved = deferred<void>();
        const save = page.write.getMockImplementation();
        if (late)
          page.write.mockImplementationOnce(async (...input) => {
            await saved.promise;
            const answer = await save?.(...input);
            if (answer === undefined) throw Error('Missing saved answer for ' + id);
            return answer;
          });
        else page.write.mockRejectedValueOnce(lost ? new TypeError('Failed to fetch') : refusal);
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
        const passDeadline = late ? holdDeadline() : undefined;
        const first = await send(1);
        await passDeadline?.();
        if (lost) await expectReachable();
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
        if (end === beside)
          page.write.mockRejectedValueOnce(
            await coreFailure(400, 'invalid_request', 'Invalid request.')
          );
        if (end !== left) {
          expect((await send(2)).id).not.toEqual(first.id);
          expect(page.calls.length).toBe(2);
        }
        if (!late) return;
        // A-web-late-answer-P2: the late save has one notice of its own, while its read is owed and after.
        onlineManager.setOnline(false);
        try {
          await act(async () => saved.resolve());
          await expectOneLateNotice(page.ownNotice);
        } finally {
          await act(async () => onlineManager.setOnline(true));
        }
        await expectOneLateNotice(page.ownNotice);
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
      await user.click(field());
      await user.paste(value);
      expect(field()).toHaveValue(value);
    },
    field,
    read: () => field().value,
  };
}
