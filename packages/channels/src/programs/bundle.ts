import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/** The official programs, each with the only addresses that it may send a secret to. */
export const PROGRAM_ADDRESSES = {
  discord: {
    DISCORD_API: 'https://discord.com/api/v10',
    // Discord names the host at run time. It has to be this one or one under it.
    DISCORD_GATEWAY: 'wss://discord.gg',
  },
} as const;

/**
 * Writes one official program as a single file, because a program may read only its own file. A release
 * takes the addresses above; only a test of a program gives others.
 */
export async function bundleProgram(
  id: keyof typeof PROGRAM_ADDRESSES,
  file: string,
  addresses: Readonly<Record<string, string>> = PROGRAM_ADDRESSES[id]
) {
  await build({
    entryPoints: [fileURLToPath(new URL(`./${id}.ts`, import.meta.url))],
    outfile: file,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    define: Object.fromEntries(
      Object.entries(addresses).map(([name, address]) => [name, JSON.stringify(address)])
    ),
  });
}
