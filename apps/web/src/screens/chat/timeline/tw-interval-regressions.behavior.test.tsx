import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  id,
  page,
  renderStream,
  run,
  segment,
  step,
  THREAD,
  transport,
  WS,
} from './__fixtures__/interval';

/** Let admitted effects replace transient DOM before exercising a live keyboard disclosure. */
async function settleStream(container: HTMLElement, interval: string) {
  await within(container).findByText('Current admitted request');
  await within(container).findByRole('button', { name: interval });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
}

async function openInterval(container: HTMLElement, interval: string) {
  const button = within(container).getByRole('button', { name: interval });
  button.focus();
  fireEvent.keyDown(button, { key: 'Enter', code: 'Enter', charCode: 13, keyCode: 13 });
  fireEvent.keyUp(button, { key: 'Enter', code: 'Enter', charCode: 13, keyCode: 13 });
  await waitFor(() =>
    expect(within(container).getByRole('button', { name: interval })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  );
}

function memberIds(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>('[data-plan-member]')].map((node) =>
    node.getAttribute('data-plan-member')
  );
}

function planSection(container: HTMLElement) {
  const section = container.querySelector<HTMLElement>('[data-plan-coverage]');
  if (!section) throw new Error('The admitted plan progress section is missing.');
  return section;
}

/** A full newest step page whose interval member exists only on its earlier continuation. */
function olderIntervalFixture(frameCursor: boolean, positionedNarrative: boolean) {
  const base = run(
    [segment(frameCursor ? 'frame-edge' : 'narrative-edge', 'Earlier interval', 2, 7, 1)],
    'complete'
  );
  const current = {
    ...base,
    admissionOrder: frameCursor ? 31 : 1,
    narrative: base.narrative.map((item) => ({
      ...item,
      ...(positionedNarrative ? { firstPublicationSequence: 1 } : {}),
    })),
    statistics: {
      ...base.statistics,
      steps: 51,
      itemCounts: { 'tool-call': 51, 'user-message': 1 },
    },
  };
  const older = frameCursor
    ? Array.from({ length: 30 }, (_, index) => {
        const empty = run([], 'complete');
        return {
          ...empty,
          id: id('tu', 1000 + index),
          admissionOrder: index + 1,
          narrative: [],
          statistics: { ...empty.statistics, messages: 0, itemCounts: {} },
        };
      })
    : [];
  const runs = page([...older, current], [], 'runs', {
    before: frameCursor ? 'earlier-runs' : null,
  });
  const later = Array.from({ length: 50 }, (_, index) =>
    step(200 + index, `Later step ${index}`, 100 + index)
  );
  const earlier = step(2, 'Earlier canonical member', 3);
  return {
    ...transport({
      runs,
      currentItems: page([], later, 'items', { before: 'earlier-steps' }),
      pages: {
        'earlier-steps': page([], [earlier], 'items', { after: 'later-steps' }),
        'earlier-runs': page(older),
      },
    }),
    earlier,
  };
}

/** The interval's continuation is not interchangeable with the outer run-header control. */
async function loadEarlierMember(
  container: HTMLElement,
  fixture: ReturnType<typeof olderIntervalFixture>
) {
  await settleStream(container, 'Earlier interval · 1 steps');
  await openInterval(container, 'Earlier interval · 1 steps');
  await waitFor(() => expect(fixture.reads.some((read) => read.view === 'items')).toBe(true));
  const earlier = await within(planSection(container)).findByRole('button', {
    name: 'Load earlier',
  });
  const before = fixture.reads.length;
  fireEvent.click(earlier, { detail: 0, button: 0 });
  await waitFor(() => expect(fixture.reads.length).toBeGreaterThan(before));
  const continuation = fixture.reads.slice(before).find((read) => read.cursor != null);
  expect(continuation).toMatchObject({
    workspaceId: WS,
    threadId: THREAD,
    cursor: 'earlier-steps',
  });
  expect(continuation?.view).toBeUndefined();
  await waitFor(() => expect(memberIds(container)).toEqual([fixture.earlier.id]));
  expect(within(planSection(container)).getByText('Earlier canonical member')).toBeVisible();
}

describe('TW-INTERVAL independent ownership and cursor regressions', () => {
  it('W1: separates two stream owners, preserves the first member and starts a remount closed', async () => {
    const interval = 'Independent interval · 1 steps';
    const member = step(2, 'Shared canonical member', 3);
    const make = () =>
      transport({
        runs: page([run([segment('independent', 'Independent interval', 2, 7, 1)], 'complete')]),
        currentItems: page([], [member], 'items'),
      });
    const first = renderStream(make().client);
    await settleStream(first.container, interval);
    await openInterval(first.container, interval);
    await waitFor(() => expect(memberIds(first.container)).toEqual([member.id]));

    const secondFixture = make();
    const second = renderStream(secondFixture.client);
    await settleStream(second.container, interval);
    const duringSecond = {
      secondExpanded: within(second.container)
        .getByRole('button', { name: interval })
        .getAttribute('aria-expanded'),
      secondStepReads: secondFixture.reads.filter((read) => read.view === 'items').length,
      firstMembers: memberIds(first.container),
    };
    first.unmount();
    second.unmount();

    const remountFixture = make();
    const remount = renderStream(remountFixture.client);
    await settleStream(remount.container, interval);
    const observed = {
      ...duringSecond,
      remountExpanded: within(remount.container)
        .getByRole('button', { name: interval })
        .getAttribute('aria-expanded'),
      remountStepReads: remountFixture.reads.filter((read) => read.view === 'items').length,
    };
    expect(observed).toEqual({
      secondExpanded: 'false',
      secondStepReads: 0,
      firstMembers: [member.id],
      remountExpanded: 'false',
      remountStepReads: 0,
    });
  });

  it('W2: a positioned earlier narrative does not mask the step-page continuation', async () => {
    const fixture = olderIntervalFixture(false, true);
    const rendered = renderStream(fixture.client);
    await loadEarlierMember(rendered.container, fixture);
  });

  it('W3: a run-frame cursor does not replace the local step-page continuation', async () => {
    const fixture = olderIntervalFixture(true, false);
    const rendered = renderStream(fixture.client);
    await loadEarlierMember(rendered.container, fixture);
  });
});
