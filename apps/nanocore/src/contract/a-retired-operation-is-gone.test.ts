// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, seedTeam, startCore } from '../test-support/core-process.js';

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

describe('a retired operation is gone', () => {
  it('a call of the retired scheduler.retry answers like a call of an operation that never existed', async () => {
    // A-EVO-44: nothing about the answer names the retirement; the operation did nothing.
    const input = { workspaceId: team.workspaceId, queueEntryId: 'qe_anything' };
    const retired = await core.call('scheduler.retry', input, team.owner.session);
    const invented = await core.call('scheduler.rewind', input, team.owner.session);
    expect(retired.status).toBe(invented.status);
    expect(retired.body).toEqual(invented.body);
    expect((retired.body as { readonly code?: string }).code).toBe('unsupported_operation');
  });

  it('the published operation document does not name the retired scheduler.retry', async () => {
    const reply = await core.request('/api/openapi.json', { method: 'GET' }, team.owner.session);
    expect(reply.status).toBe(200);
    const document = reply.body as { readonly paths?: Readonly<Record<string, unknown>> };
    expect(document.paths).toBeDefined();
    expect(Object.keys(document.paths ?? {}).some((path) => path.includes('scheduler.retry'))).toBe(
      false
    );
    expect(Object.keys(document.paths ?? {}).some((path) => path.includes('scheduler.list'))).toBe(
      true
    );
  });
});
