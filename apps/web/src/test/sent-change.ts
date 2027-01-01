import { screen } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';

type User = Pick<ReturnType<typeof userEvent.setup>, 'click'>;
type Scope = Pick<typeof screen, 'findByRole'>;

export const unknownOutcome = {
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
