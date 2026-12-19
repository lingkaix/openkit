import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { describeOperation, operationCatalog } from '../skills/openkit-operations.mjs';

// Identity / Inbound Credentials and Policy / Technical Administration.
test('account lookup directs changes to an existing identity or administrator role to a human in Web', () => {
  const lookup = describeOperation('user.lookup');
  assert.equal(lookup.mutating, false);
  assert.equal(lookup.inputSensitivity, 'secret stdin');
  assert.match(lookup.requiredAccess, /email/i);
  assert.match(lookup.requiredAccess, /grant.*revoke.*administrator/i);
  assert.match(lookup.requiredAccess, /human.*Web/);
});

// The installed account lookup procedure uses the returned ID in a Workspace invitation.
test('the bundled lookup returns the exact User ID and protects private selectors', async (t) => {
  const userId = 'usr_00000000-0000-7000-8000-000000000001';
  const credential = ['okt', randomUUID()].join('_');
  const contact = `${randomUUID()}@example.test`;
  const server = createServer(async (request, reply) => {
    reply.setHeader('content-type', 'application/json');
    if (request.url === '/api/meta') {
      reply.end(
        JSON.stringify({ protocolVersion: PROTOCOL_VERSION, capabilities: [], eventFamilies: [] })
      );
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const { selector } = JSON.parse(body);
    // Even a display name echoing the input must pass through the output protection.
    const displayName = selector.email ?? selector.displayName ?? credential;
    reply.end(JSON.stringify({ userId, displayName, status: 'active' }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');

  for (const selector of [
    { targetUserId: userId },
    { email: contact },
    { displayName: randomUUID() },
  ]) {
    const child = spawn(
      process.execPath,
      ['skills/openkit-ops/scripts/openkit', 'ops', 'call', 'user.lookup', '--input', '-'],
      {
        env: {
          OPENKIT_NANOCORE_URL: `http://127.0.0.1:${server.address().port}`,
          OPENKIT_NANOCORE_TOKEN: credential,
        },
      }
    );
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const closed = once(child, 'close');
    child.stdin.end(JSON.stringify({ selector }));
    const [exit] = await closed;
    for (const value of [credential, contact, selector.displayName]) {
      if (value) assert.equal((stdout + stderr).includes(value), false);
    }
    assert.equal(exit, 0);
    const { data } = JSON.parse(stdout);
    assert.equal(data.userId, userId);
    assert.equal(data.status, 'active');
  }
});

test('the operator CLI delivers a User-wide MCP credential to its named destination without disclosing it', async () => {
  const operation = operationCatalog.find(({ id }) => id === 'token.create');
  assert.match(operation.requiredAccess, /delegat/i);
  assert.match(operation.requiredAccess, /non-admin/i);
  const endpoint = 'https://app.example.test';
  const destination = 'coordinator';
  const input = {
    scope: 'user',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceIds: [],
    forMcpClient: true,
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  let prepared = false;
  let delivered = false;
  const value = randomUUID();
  const result = await operation.handler(
    {
      endpoint,
      credentialStore: {
        preflightNamedWrite(slot) {
          assert.deepEqual(slot, { baseUrl: endpoint, destination });
          prepared = true;
        },
        writeNamedToken({ token, ...slot }) {
          assert.deepEqual(slot, { baseUrl: endpoint, destination });
          delivered = token === value;
          return 'encrypted-file';
        },
      },
      client: {
        operations: {
          'token.create': async (request) => {
            assert.equal(prepared, true);
            assert.deepEqual(request, input);
            return { record: { scope: request.scope }, token: value };
          },
        },
      },
    },
    operation.inputSchema.parse({ ...input, destination })
  );
  assert.equal(delivered, true);
  assert.equal(result.destination, destination);
  assert.equal(JSON.stringify(result).includes(value), false);
});
