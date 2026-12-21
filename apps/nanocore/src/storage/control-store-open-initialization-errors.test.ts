// openkit-test-platform: posix

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { metadata, standaloneUserFixture } from './test-support/control-store-pool.fixture.js';

describe('control store open initialization errors', () => {
  it('retains closed initialization errors without exposing native diagnostic data', async () => {
    const f = await standaloneUserFixture();
    const bad = join(f.root, 'bad.sqlite');
    writeFileSync(bad, 'private invalid database marker');
    await expect(
      f.client.open({ database: 'bad', path: bad, create: false, initialize: 'user' })
    ).rejects.toMatchObject({ code: 'integrity' });
    await expect(
      f.client.open({
        database: 'bad-scope',
        path: join(f.root, 'unopened.sqlite'),
        create: true,
        initialize: 'app' as never,
      })
    ).rejects.toMatchObject({ code: 'invalid-request', commit: 'not-committed' });
    await expect(
      f.client.write('user', metadata('healthy')).then((outcome) => outcome.results)
    ).resolves.toHaveLength(1);
  });
});
