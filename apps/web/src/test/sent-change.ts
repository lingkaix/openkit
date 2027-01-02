import { act, fireEvent, screen, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { onTestFinished, vi } from 'vitest';

export async function pressPastDeadline(button: HTMLElement) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fireEvent.click(button);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_001);
    });
  } finally {
    vi.useRealTimers();
  }
}

/** Keeps the 30 s limit of an answer in the hands of the test. Every other timer runs as usual. */
export function holdDeadline() {
  const timer = globalThis.setTimeout;
  const due: (() => void)[] = [];
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    run: () => void,
    ms?: number
  ) => {
    if (ms !== 30_000) return timer(run, ms);
    due.push(run);
    return timer(() => {}, 0);
  }) as typeof setTimeout);
  onTestFinished(() => spy.mockRestore());
  return async () => {
    spy.mockRestore();
    if (!due.length) throw Error('No answer was awaited.');
    await act(async () => {
      for (const run of due) run();
    });
  };
}

type User = Pick<ReturnType<typeof userEvent.setup>, 'click'>;
type Scope = Pick<typeof screen, 'findByRole'>;

export const unknownOutcome = {
  checkpoint: (id: string) => `We don't know if checkpoint ${id} was released.`,
  automationCreated: "We don't know if the automation was created.",
  automationUpdated: (id: string) => `We don't know if automation ${id} was updated.`,
  automationPaused: (id: string) => `We don't know if automation ${id} was paused.`,
  automationDeleted: (id: string) => `We don't know if automation ${id} was deleted.`,
  exportWorkspace: "We don't know if the Workspace was exported.",
  rebind: (id: string) => `We don't know if a new Vault item was created from ${id}.`,
  accountResult: "Couldn't confirm the result. Check your connection and try again.",
  invitationAccepted: "We don't know if the invitation was accepted.",
  proposal: "We don't know if your proposal decision was recorded.",
  pageCreate: "We don't know if the notebook page was created.",
  pageEdit: (path: string) => `We don't know if the changes to ${path} were saved.`,
  pageRemove: (path: string) => `We don't know if the page ${path} was removed.`,
  pagesRestore: "We don't know if the selected pages were restored.",
  masksLift: "We don't know if the selected masks were lifted.",

  assistant: "We don't know if the Personal Assistant opened.",
  message: "We don't know if your message arrived.",
  rename: "We don't know if the thread was renamed.",
  archive: "We don't know if the thread was archived.",
  interrupt: "We don't know if the run was stopped.",
  goal: "We don't know if the Goal was created.",
  permissionTakenBack: "We don't know if the Coordinator's permission was taken back.",
  permission: "We don't know if the Coordinator received the permission.",
  answers: "We don't know if your answers arrived.",
  approval: "We don't know if your decision was recorded.",
  review: "We don't know if your review was recorded.",
  read: "We don't know if the messages were marked as read.",
  save: "We don't know if your changes were saved.",

  card: "We don't know if the card was added.",
  conversation: "We don't know if the conversation was linked.",
  cancelGoal: "We don't know if the Goal was cancelled.",
  choice: "We don't know if your choice was recorded.",
  assessment: "We don't know if your assessment was recorded.",
  version: "We don't know if the new version was saved.",
  zip: "We don't know if the ZIP was extracted.",
  artifactImport: "We don't know if the Artifact was imported.",
  correction: "We don't know if your correction was saved.",
  scheduled: "We don't know if the scheduled work was cancelled.",
  recovery: "We don't know if your recovery decision was recorded.",

  deleteWorkspace: "We don't know if Market research was deleted.",
  archiveWorkspace: "We don't know if archiving started for Market research.",
  reopenWorkspace: "We don't know if Market research was reopened.",
  saveName: "We don't know if the Workspace name was saved.",
  logout: "We don't know if Codex primary was logged out.",
  bankedReset: "We don't know if a banked reset was used.",
  setting: "We don't know if the setting was saved.",
  backup: "We don't know if the backup was created.",
  update: "We don't know if the update was started.",
  disable: "We don't know if access for Robin was disabled.",
  endHost: "We don't know if Host host-1 was ended for good.",
  signOutHost: "We don't know if Host host-1 was signed out.",
  endKey: "We don't know if the key Bridge was ended.",
  deleteSandbox: "We don't know if the Sandbox was deleted.",
  recoverResult: "We don't know if the original result was recovered.",
  applyConfiguration: "We don't know if the configuration was applied.",
  restoreWorkspace: "We don't know if Studio was restored.",
  restoreAccess: "We don't know if your Workspace access was restored.",
  provider: "We don't know if the provider OpenRouter was created.",
  localBundle: "We don't know if the provider Absent GW Local was created.",
  staleBundle:
    "We don't know if the provider Stale Preset Local was created and the preset routes for core were replaced.",
  stalePreset: "We don't know if the provider stale-preset-local was created.",
  pendingProvider: "We don't know if the provider codex-pending was created.",
  removeProvider: "We don't know if the provider Demo provider was removed.",
  saveKey: "We don't know if the API key for Demo provider was saved.",
  createGrant: "We don't know if the grant was created.",
  replaceGrant: "We don't know if the grant was replaced.",
  lockVault: "We don't know if the Vault was locked.",
  unlockVault: "We don't know if the Vault was unlocked.",
  saveSecret: "We don't know if the secret was saved.",
  replaceSecret: "We don't know if the secret was replaced.",
  issueGrant: "We don't know if the grant was issued.",
  emergency: "We don't know if the emergency withdrawal was completed.",
  add: "We don't know if the connection was added.",
  open: "We don't know if channel confirmation started.",
  key: "We don't know if the connection key was replaced.",
  move: "We don't know if channel confirmation restarted.",
  confirmPair: "We don't know if the pair in Alpha was confirmed.",
  closePair: "We don't know if the pair was closed and its message text removed.",
  workerGrant: "We don't know if permission for Workers was saved.",
  stage: "We don't know if the definition was saved.",
  grant: "We don't know if permission for people and their agents was saved.",
  select: "We don't know if the system was turned on.",
};
/** What a notice says about a draft. The cases check the meaning, not the whole sentence. */
export const draftNotice = {
  cleared: /arrived\. This draft was cleared/,
  kept: /earlier version arrived/,
  sameAgain: /unchanged repeats the same/,
  changedCanDouble: /change it and send again/,
  changeForNew: /Change it to send a new one/,
};
export const repeatLabel = 'Send the same again';
export const lookLabel = 'Look again';
export const leaveLabel = 'Leave it';

export async function lookAgain(user: User, scope: Scope = screen) {
  await user.click(await scope.findByRole('button', { name: lookLabel }));
}

export async function repeatChange(user: User, scope: Scope = screen) {
  await user.click(await scope.findByRole('button', { name: repeatLabel }));
}

export async function leaveChange(user: User, scope: Scope = screen) {
  await user.click(await scope.findByRole('button', { name: leaveLabel }));
}

export async function backToDraft(user: User, scope: Scope = screen) {
  await user.click(await scope.findByRole('button', { name: 'Back to draft' }));
}

export const failedResultRead = "Saved. Couldn't read the latest state.";

export async function retryResultRead(user: User) {
  const notice = (await screen.findByText(failedResultRead)).closest('[role="alert"]');
  if (!(notice instanceof HTMLElement)) throw new Error('Missing result read alert');
  await user.click(within(notice).getByRole('button', { name: 'Try again' }));
}
