import { createHash } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function readJson(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 512 * 1024) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

let sent = false;
let socket;
try {
  const [command, ...extra] = process.argv.slice(2);
  if (extra.length || !['list', 'describe', 'read', 'call'].includes(command)) throw new Error();
  if (command === 'read') {
    console.log(
      JSON.stringify({
        outcome: 'unavailable',
        message: 'No Action reads today. An App exports changes only, so no Action reads.',
      })
    );
    process.exit(1);
  }
  const input = await readJson(process.stdin);
  const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const key = createHash('sha256').update(root).digest('hex').slice(0, 32);
  const prefix = `openkit-actions-${key}-`;
  let directory;
  for await (const entry of await opendir('/tmp')) {
    if (!entry.name.startsWith(prefix)) continue;
    if (directory || !entry.isDirectory()) throw new Error();
    directory = join('/tmp', entry.name);
  }
  if (!directory) throw new Error();
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) throw new Error();
  socket = connect(join(directory, 'a'));
  socket.setTimeout(35_000, () => socket.destroy());
  socket.once('connect', () => {
    sent = true;
    socket.end(JSON.stringify({ command, input }));
  });
  const reply = await readJson(socket);
  if (reply.outcome !== 'success') process.exitCode = 1;
  console.log(JSON.stringify(reply));
} catch {
  console.log(JSON.stringify({ outcome: sent ? 'unknown' : 'unavailable' }));
  process.exitCode = 1;
} finally {
  socket?.destroy();
}
