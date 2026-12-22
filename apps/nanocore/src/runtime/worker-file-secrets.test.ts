import { expect, it } from 'vitest';
import { createSecretCheck } from './worker-file-secrets.js';

const SECRET = 'q'.repeat(20) + 'Z_-9'.repeat(6);
const pass = (text: string, size: number) => {
  const check = createSecretCheck(['another-secret', SECRET]);
  for (let at = 0; at < text.length; at += size) check(Buffer.from(text.slice(at, at + size)));
};

it('A-VLT-17: a file with a credential of its Worker is refused, wherever its chunks divide it', () => {
  for (const size of [1, 7, 43, 44, 1000])
    expect(() => pass(`before ${SECRET} after`, size)).toThrow(/credential/);
  for (const size of [1, 7, 1000])
    expect(() => pass(`before ${SECRET.slice(1)} after`, size)).not.toThrow();
});
