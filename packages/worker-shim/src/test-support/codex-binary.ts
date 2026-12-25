import { createRequire } from 'node:module';
import { join } from 'node:path';

const triples: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
};

/**
 * Finds the native program of the Codex version that this package pins.
 *
 * @returns The absolute path of the program.
 * @throws When Codex has no build for this platform.
 */
export function codexBinary(): string {
  const platform = `${process.platform}-${process.arch}`;
  const triple = triples[platform];
  if (!triple) throw new Error(`Unsupported Codex test platform ${platform}`);
  const codex = createRequire(import.meta.url).resolve('@openai/codex/package.json');
  const vendorPackage = createRequire(codex).resolve(`@openai/codex-${platform}/package.json`);
  const program = process.platform === 'win32' ? 'codex.exe' : 'codex';
  return join(vendorPackage, '..', 'vendor', triple, 'bin', program);
}
