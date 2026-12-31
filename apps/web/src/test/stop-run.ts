import { screen, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';

/** Stops the run the way a person does: Stop run, then the confirmation. */
export async function stopTheRun(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Stop run' }));
  const question = await screen.findByRole('dialog', { name: 'Stop this run?' });
  await user.click(within(question).getByRole('button', { name: 'Stop run' }));
}
