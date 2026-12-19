import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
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
