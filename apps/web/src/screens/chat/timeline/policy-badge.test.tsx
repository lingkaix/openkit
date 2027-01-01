import { allocateEntityId } from '@openkit/protocol';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { timelineCopy } from './copy';
import { PolicyBadge } from './tb7';

it('shows a proved routine allow without offering a decision to open', () => {
  render(
    <MemoryRouter>
      <PolicyBadge
        workspaceId={allocateEntityId('ws')}
        policy={{
          outcome: 'allowed',
          capabilityCallId: allocateEntityId('cap'),
          permissionDecisionId: null,
        }}
      />
    </MemoryRouter>
  );
  expect(screen.getByText(timelineCopy.allowedByPolicy)).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});

it.each([
  ['allowed', timelineCopy.allowedByPolicy],
  ['denied', timelineCopy.deniedByPolicy],
] as const)('opens the recorded decision from an %s badge', (outcome, name) => {
  const workspaceId = allocateEntityId('ws');
  const permissionDecisionId = allocateEntityId('pd');
  render(
    <MemoryRouter>
      <PolicyBadge
        workspaceId={workspaceId}
        policy={{ outcome, capabilityCallId: allocateEntityId('cap'), permissionDecisionId }}
      />
    </MemoryRouter>
  );
  expect(screen.getByRole('link', { name })).toHaveAttribute(
    'href',
    `/w/${workspaceId}/decisions/${permissionDecisionId}`
  );
});
