import { randomInt } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { createServer } from 'node:net';

const reservations = new Set<Socket>();

/**
 * Each test process claims a Host port over UDP until its Data Roots are disposed.
 * TCP stays free for Core, even across restarts. Probe it too in case a different service uses it.
 */
export async function reserveHostPort(
  exclude: ReadonlySet<number> = new Set(),
  firstPort?: number
): Promise<number> {
  for (let attempt = 0; attempt < 64; attempt++) {
    const port = attempt === 0 && firstPort !== undefined ? firstPort : randomInt(20_000, 32_000);
    if (exclude.has(port)) continue;
    const claim = createSocket('udp4');
    try {
      claim.bind({ address: '127.0.0.1', port, exclusive: true });
      await once(claim, 'listening');
      const probe = createServer();
      probe.listen(port, '127.0.0.1');
      await once(probe, 'listening');
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      reservations.add(claim.unref());
      return port;
    } catch (error) {
      claim.close();
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('Could not reserve a loopback port for the test Host.');
}

export function releaseHostPorts(): void {
  for (const socket of reservations) socket.close();
  reservations.clear();
}
