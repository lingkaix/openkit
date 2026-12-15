import { expect, it } from 'vitest';
import { host } from './core-write-witness-host.fixture.js';
import { journal } from './core-write-witness-journal.fixture.js';

it('K5 the Ready for one data root cannot displace a connection in another deployment', async () => {
  const first = await host();
  const second = await host();
  expect(first.deploymentId).not.toBe(second.deploymentId);
  const a = journal(first, first.readiness.connectionId);
  const b = journal(second, second.readiness.connectionId);
  const submit = async (id: string) => {
    const { input, options } = a.admission(id);
    const { result } = await first.storage.v2!.client.coreJournalClassified(
      a.database,
      input,
      options
    );
    return { ok: result.ok, row: a.object(input.mutation.object.id)?.want };
  };
  const initial = a.admission('original').options.expectedTenure;
  const other = b.admission('other').options.expectedTenure;
  expect(other).toMatchObject({
    targetId: initial.targetId,
    physicalEpoch: initial.physicalEpoch,
    connectionGeneration: initial.connectionGeneration,
  });
  expect(other.connectionId).not.toBe(initial.connectionId);
  first.storage.publicationBarrier!.registerActiveConnection(initial);
  expect(await submit('before')).toEqual({ ok: true, row: 'run' });
  second.storage.publicationBarrier!.registerActiveConnection(other);
  expect(first.storage.publicationBarrier!.isOriginalConnectionCurrent(initial)).toBe(true);
  expect(await submit('after')).toEqual({ ok: true, row: 'run' });
});
