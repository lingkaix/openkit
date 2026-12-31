// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { operationCatalog } from '../skills/openkit-operations.mjs';

// Identity / Account creation. Only the human operator receives the private delivery path.
test('registration delivery refuses an occupied path before issuance and prints only the protected path and public link', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'registration-delivery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destinationPath = join(root, 'setup');
  const operation = operationCatalog.find((entry) => entry.id === 'user.registration-invite');
  const input = operation.inputSchema.parse({
    destination: destinationPath,
    email: randomUUID() + '@example.test',
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const code = randomBytes(32).toString('base64url');
  let issued = false;
  const context = {
    endpoint: 'https://app.example.test',
    client: {
      operations: {
        'user.registration-invite': async (request) => {
          assert(!('destination' in request));
          assert.equal(statSync(destinationPath).mode & 0o777, 0o600);
          issued = true;
          return { code };
        },
      },
    },
  };
  const delivery = await operation.handler(context, input);
  assert.equal(issued, true);
  assert.equal(JSON.stringify(delivery).includes(code), false);
  assert.deepEqual(delivery, {
    destinationPath,
    setupLink: 'https://app.example.test/?register=1',
  });
  const deliveredFile = `${code}\nhttps://app.example.test/?register=1#${code}\n`;
  assert.equal(readFileSync(destinationPath, 'utf8'), deliveredFile);
  issued = false;
  await assert.rejects(operation.handler(context, input));
  assert.equal(issued, false);
  assert.equal(readFileSync(destinationPath, 'utf8'), deliveredFile);
});

test('the bundled invitation command returns a usable path without the recipient or code', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'private-registration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destination = join(root, 'setup');
  const code = randomBytes(32).toString('base64url');
  const email = [randomUUID(), 'example.test'].join('@');
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/api/meta') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ protocolVersion: PROTOCOL_VERSION, capabilities: [], eventFamilies: [] })
      );
      return;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(
    process.execPath,
    [
      'skills/openkit-ops/scripts/openkit',
      'ops',
      'call',
      'user.registration-invite',
      '--input',
      '-',
    ],
    {
      env: {
        OPENKIT_NANOCORE_URL: endpoint,
        OPENKIT_NANOCORE_TOKEN: ['okt', randomUUID()].join('_'),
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
  child.stdin.end(JSON.stringify({ destination, email, expiresAt: '2099-01-01T00:00:00.000Z' }));
  const [exit] = await closed;
  for (const secret of [email, code]) assert.equal((stdout + stderr).includes(secret), false);
  assert.equal(exit, 0);
  const result = JSON.parse(stdout);
  assert.deepEqual(result.data, {
    destinationPath: destination,
    setupLink: endpoint + '/?register=1',
  });
  assert.equal(
    readFileSync(result.data.destinationPath, 'utf8'),
    `${code}\n${endpoint}/?register=1#${code}\n`
  );
});
