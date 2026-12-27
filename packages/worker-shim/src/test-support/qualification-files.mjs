import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/** Readers may consume a snapshot as soon as its name exists. */
export function publishFile(path, contents) {
  const previous = statSync(path, { throwIfNoEntry: false });
  const staging = join(dirname(path), `.${randomUUID()}.tmp`);
  const fd = openSync(staging, 'wx', previous?.mode);
  try {
    try {
      writeFileSync(fd, contents);
      if (previous) fchmodSync(fd, previous.mode & 0o777);
    } finally {
      closeSync(fd);
    }
    renameSync(staging, path);
  } catch (error) {
    unlinkSync(staging);
    throw error;
  }
}

/** The sleeper runs in a temporary directory, so import the publisher by absolute URL. */
export function writeSleeper(sleeper, survivor) {
  writeFileSync(
    sleeper,
    `import { publishFile } from ${JSON.stringify(import.meta.url)};
publishFile(${JSON.stringify(survivor)}, JSON.stringify({ pid: process.pid }));
setInterval(() => undefined, 1000);
`
  );
}
