import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { hrefOf, resolve } from '../chat/timeline/resolve';
import { GatewayConfiguration } from './GatewayConfiguration';

const VIEW_HEIGHT = 240;

function model(id: string, displayName: string) {
  return { id, displayName, capabilities: [], routing: { strategy: 'manual' }, routes: [] };
}

const diagnostics = {
  providers: { registry: [] },
  gateway: {
    defaultModelId: 'near',
    titleModelId: null,
    transcription: null,
    models: [model('near', 'Near model'), model('far', 'Far model')],
  },
} as never;

const unusedClient = {
  operations: new Proxy({}, { get: () => () => Promise.reject(new Error('unused')) }),
} as unknown as CoreClient;

function OpenModel({ id }: { id: string }) {
  const href = hrefOf(resolve({ kind: 'gateway', logicalModelId: id }));
  return <Link to={href ?? '/settings/gateway'}>Open model</Link>;
}

function renderGateway(initial: string, client = unusedClient) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[initial]}>
          <Routes>
            <Route path="/from" element={<OpenModel id="far" />} />
            <Route
              path="/settings/gateway"
              element={
                <GatewayConfiguration
                  client={client}
                  disconnected={false}
                  diagnostics={diagnostics}
                  onChanged={() => undefined}
                />
              }
            />
          </Routes>
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

describe('Gateway model anchor', () => {
  const original = HTMLElement.prototype.scrollIntoView;

  afterEach(() => {
    HTMLElement.prototype.scrollIntoView = original;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
  });

  it('opens the Gateway page with that model row in the viewport and focused', async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: VIEW_HEIGHT });
    HTMLElement.prototype.scrollIntoView = function scrollIntoView() {
      const top = 32;
      const height = 64;
      this.getBoundingClientRect = () => ({
        x: 0,
        y: top,
        top,
        left: 0,
        right: 180,
        bottom: top + height,
        width: 180,
        height,
        toJSON() {
          return {};
        },
      });
    };
    renderGateway('/from');
    await user.click(screen.getByRole('link', { name: 'Open model' }));
    const row = await screen.findByRole('region', { name: 'Far model' });
    expect(document.activeElement).toBe(row);
    expect(row.id).toBe('gateway-model-far');
    const box = row.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(document.activeElement).not.toBe(screen.getByRole('region', { name: 'Near model' }));
  });

  it('says the model is not listed and does not focus another model', async () => {
    renderGateway('/settings/gateway?model=missing');
    const message = await screen.findByText('That model is not listed.');
    expect(screen.getAllByRole('status')).toContain(message);
    expect(document.activeElement).not.toBe(screen.getByRole('region', { name: 'Near model' }));
    expect(document.activeElement).not.toBe(screen.getByRole('region', { name: 'Far model' }));
  });
});

const voice = { id: 'voice', providerProfileId: 'speech', providerModel: 'whisper-1' };
const GATEWAY_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'gateway' as const,
  instanceId: 'default',
};
const GEN = 'sha256:0000000000000000000000000000000000000000000000000000000000000001';

function gatewayRead(revisionId: string, document: Record<string, unknown>) {
  return {
    key: GATEWAY_KEY,
    targetGeneration: GEN,
    readSet: { expectedRevision: revisionId, targetGeneration: GEN, dependencies: [] },
    currentRevisionId: revisionId,
    selectedRevision: {
      key: GATEWAY_KEY,
      revisionId,
      predecessorId: null,
      documentDigest: revisionId,
      documentVersion: 1,
      schemaVersion: 1,
      origin: 'publication' as const,
      removed: false,
      publishedAt: '2026-12-28T00:00:00.000Z',
      decisionId: 'dec_1',
      auditEventId: 'aud_1',
      reason: null,
    },
    document,
  };
}

it.each([
  { name: 'absent', transcription: undefined, count: 0 },
  { name: 'one route', transcription: { routes: [voice] }, count: 1 },
  { name: 'missing routes', transcription: voice, count: null },
])('opens the transcription editor with $name', async ({ transcription, count }) => {
  const client = {
    operations: {
      'config.read': async () =>
        gatewayRead('sha256:1111111111111111111111111111111111111111111111111111111111111111', {
          schemaVersion: 1,
          requiredFeatures: ['openkit.gateway-routing.v1'],
          ...(transcription !== undefined ? { transcription } : {}),
        }),
    },
  } as unknown as CoreClient;
  renderGateway('/settings/gateway', client);
  await userEvent.setup().click(screen.getByRole('button', { name: 'Edit transcription chain' }));
  const save = { name: 'Save transcription chain' };
  if (count === null) {
    expect(await screen.findByText(/Authored source is invalid/)).toBeVisible();
    expect(screen.queryByRole('button', save)).not.toBeInTheDocument();
    return;
  }
  const routes = await screen.findByRole('list', { name: 'Route members' });
  expect(within(routes).queryAllByRole('listitem')).toHaveLength(count);
  expect(screen.getByRole('button', save)).toBeEnabled();
});

it('withholds Save when a reloaded source has transcription without routes', async () => {
  const user = userEvent.setup();
  let source = gatewayRead(
    'sha256:1111111111111111111111111111111111111111111111111111111111111111',
    { schemaVersion: 1, requiredFeatures: ['openkit.gateway-routing.v1'] }
  );
  const client = {
    operations: { 'config.read': async () => source },
  } as unknown as CoreClient;
  renderGateway('/settings/gateway', client);
  await user.click(screen.getByRole('button', { name: 'Edit transcription chain' }));
  const save = { name: 'Save transcription chain' };
  expect(await screen.findByRole('button', save)).toBeEnabled();
  source = gatewayRead('sha256:2222222222222222222222222222222222222222222222222222222222222222', {
    schemaVersion: 1,
    requiredFeatures: ['openkit.gateway-routing.v1'],
    transcription: voice,
  });
  await user.click(screen.getByRole('button', { name: 'Reload source revision' }));
  expect(await screen.findByText(/Authored source is invalid/)).toBeVisible();
  expect(screen.queryByRole('button', save)).not.toBeInTheDocument();

  // Paired control: reloading the same source shape with a valid route re-enables Save.
  source = gatewayRead('sha256:3333333333333333333333333333333333333333333333333333333333333333', {
    schemaVersion: 1,
    requiredFeatures: ['openkit.gateway-routing.v1'],
    transcription: { routes: [voice] },
  });
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('button', save)).toBeEnabled();
});
