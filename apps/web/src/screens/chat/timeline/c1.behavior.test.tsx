import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAccountMutation } from '../../account/session';
import { ThreadStream } from '../ThreadStream';
import {
  io,
  MINUTE,
  renderStream,
  SERVER,
  THREAD,
  transportErrors,
  WS,
} from './__fixtures__/clock';
import { useCorrectedTimelineNow } from './time';

afterEach(() => {
  expect(transportErrors.splice(0), 'Every transport double is schema-valid').toEqual([]);
});

function ClockOnly({ thread = THREAD }: { thread?: string }) {
  const now = useCorrectedTimelineNow(WS, thread, true);
  return (
    <output aria-label="Scope clock">{Math.floor((now - (SERVER - 40 * MINUTE)) / MINUTE)}</output>
  );
}
function AccountBoundary() {
  const [show, setShow] = useState(true);
  const mutation = useAccountMutation();
  return (
    <>
      {show ? <ThreadStream workspaceId={WS} threadId={THREAD} /> : null}
      <ClockOnly />
      <output aria-label="Account transition">
        {mutation.isSuccess ? 'signed out' : 'active'}
      </output>
      <button
        type="button"
        onClick={async () => {
          setShow(false);
          await mutation.mutateAsync({ operation: 'signOut', email: '', password: '', name: '' });
        }}
      >
        Sign out
      </button>
    </>
  );
}
describe('C1 independent clock witnesses through real SDK transport', () => {
  it('gives the same 40-minute duration to Now and the current run summary', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER + 5 * MINUTE);
    io.run = true;
    renderStream([new Date(SERVER).toISOString()]);
    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    const run = document.querySelector('[data-entry="run"]') as HTMLElement;
    expect(run).not.toBeNull();
    console.log('C1 run summary:', run.textContent);
    expect(within(run).getByText('40 min')).toBeInTheDocument();
  });
  it('measures retained refresh age in the receipt clock domain, not five minutes of skew', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER - 5 * MINUTE);
    io.run = true;
    const view = renderStream([new Date(SERVER).toISOString()]);
    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
    io.failTimeline = true;
    await view.queryClient.invalidateQueries({ queryKey: ['thread-timeline', WS, THREAD] });
    await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
    await screen.findByText(/^Updated .* ago$/);
    console.log(
      'C1 retained ages:',
      screen.queryAllByText(/Updated .* ago/).map((n) => n.textContent)
    );
    expect(screen.getByText('Updated 0 s ago')).toBeInTheDocument();
  });
  // DESIGN.md §9.12. Retained data reports the age of its last successful read.
  it('shows two minutes of retained history after three missed refreshes despite clock skew', async () => {
    const loaded = SERVER - 5 * MINUTE;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(loaded);
    io.run = true;
    const view = renderStream([new Date(SERVER).toISOString()]);
    expect(await screen.findByText('Running a command · 40 min')).toBeVisible();
    await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
    io.failTimeline = true;

    for (const [elapsed, age] of [
      [0, '0 s'],
      [MINUTE, '1 min'],
      [2 * MINUTE, '2 min'],
    ] as const) {
      clock.mockReturnValue(loaded + elapsed);
      await act(async () => {
        await expect(
          view.queryClient.refetchQueries(
            { queryKey: ['thread-timeline', WS, THREAD], type: 'active' },
            { throwOnError: true }
          )
        ).rejects.toMatchObject({ status: 503 });
      });
      expect(await screen.findByText(`Updated ${age} ago`)).toBeVisible();
      expect(screen.getByText(/Running a command/)).toBeVisible();
    }
  });

  it('accepts a fresh admitted sample after the local wall clock moves backwards', async () => {
    let local = SERVER + 5 * MINUTE;
    vi.spyOn(Date, 'now').mockImplementation(() => local);
    const first = renderStream([new Date(SERVER).toISOString()]);
    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    first.unmount();
    first.queryClient.clear();
    local = SERVER - 5 * MINUTE;
    const next = renderStream([new Date(SERVER).toISOString()]);
    await waitFor(() => expect(next.queryClient.isFetching()).toBe(0));
    expect(io.dashboardReads).toBeGreaterThanOrEqual(2);
    console.log(
      'C1 after backward clock:',
      screen.queryAllByText(/Running a command/).map((n) => n.textContent)
    );
    expect(screen.getByText('Running a command · 40 min')).toBeInTheDocument();
  });
  it('drops the previous account offset before any next-account admission', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER + 5 * MINUTE);
    renderStream([new Date(SERVER).toISOString()], <AccountBoundary />);
    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    expect(screen.getByLabelText('Scope clock')).toHaveTextContent(/^40$/);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Account transition')).toHaveTextContent('signed out')
    );
    console.log('C1 post-account scope clock:', screen.getByLabelText('Scope clock').textContent);
    expect(screen.getByLabelText('Scope clock')).toHaveTextContent(/^45$/);
  });
  it('keeps an unsampled other Thread on the client clock', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER + 5 * MINUTE);
    renderStream(
      [new Date(SERVER).toISOString()],
      <>
        <ThreadStream workspaceId={WS} threadId={THREAD} />
        <ClockOnly thread="th_00000000-0000-7000-8000-0000000000c2" />
      </>
    );
    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    expect(screen.getByLabelText('Scope clock')).toHaveTextContent(/^45$/);
  });
  it('clears the offset when a fresh admitted dashboard omits the sample', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(SERVER + 5 * MINUTE);
    const view = renderStream([new Date(SERVER).toISOString(), null]);
    expect(await screen.findByText('Running a command · 40 min')).toBeInTheDocument();
    await view.queryClient.invalidateQueries({ queryKey: ['thread-dashboard', WS, THREAD] });
    expect(await screen.findByText('Running a command · 45 min')).toBeInTheDocument();
  });
});
