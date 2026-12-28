import { spawn } from 'node:child_process';
import { dlopen } from 'node:ffi';
import { createInterface } from 'node:readline';

function permission(action) {
  try {
    action();
    return 'allowed';
  } catch (error) {
    return error.code === 'ERR_ACCESS_DENIED' ? error.permission : 'other error';
  }
}

const session = process.argv[2];
const hello = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    session,
    replaces: null,
    protocolVersion: 1,
    program: {
      name: 'test',
      version: '1',
      args: process.execArgv,
      environment: Object.keys(process.env),
      spawn: permission(() => spawn(process.execPath, ['--version'])),
      ffi: permission(() => dlopen('missing-test-library', {})),
    },
    capabilities: { input: true, textLimit: 2000 },
  },
};
process.stdout.write(`${JSON.stringify(hello)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const instruction = JSON.parse(line);
  if (instruction === 'wait') {
    setInterval(() => {}, 1000);
    break;
  }
  if (instruction === 'oversize') process.stdout.write('x'.repeat(65537));
  else if (instruction === 'split') {
    const bytes = Buffer.from('{"text":"🌍"}\n{}\n');
    process.stdout.write(bytes.subarray(0, 11));
    process.stdout.write(bytes.subarray(11));
  }
}
