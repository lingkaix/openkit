import { generateKeyPairSync, randomInt, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Core, Reply } from './core-process.js';

const APPLICATION_ID = '110000000000000001';
let sent = 0;

/** What a case changes about one delivery, to make it differ from a genuine one. */
export interface Forgery {
  readonly signedBy?: DiscordSender;
  readonly applicationId?: string;
  /** Seconds between the signed time and now. */
  readonly ageSeconds?: number;
  /** Replaces text in the body after it was signed. */
  readonly rewrite?: readonly [string, string];
}

/** Discord as Core sees it: a sender that signs each private command of one Discord account. */
export class DiscordSender {
  readonly #keys = generateKeyPairSync('ed25519');

  /** Makes a stopped server deployment accept the commands that this sender signs. */
  async configure(dataRoot: string): Promise<void> {
    const path = join(dataRoot, 'config', 'server.jsonc');
    const config = JSON.parse(await readFile(path, 'utf8'));
    const publicKey = this.#keys.publicKey
      .export({ type: 'spki', format: 'der' })
      .subarray(-32)
      .toString('hex');
    await writeFile(
      path,
      JSON.stringify({
        ...config,
        server: { ...config.server, publicBaseUrl: 'https://openkit.example.invalid' },
        channels: { discord: { applicationId: APPLICATION_ID, publicKey } },
      })
    );
  }

  /** Builds the body of one `/openkit` command that a Discord account sends in its private conversation. */
  command(account: string, name: string, options: Readonly<Record<string, string>>): string {
    sent += 1;
    return JSON.stringify({
      id: `${randomInt(1_000_000, 9_999_999)}${String(sent).padStart(6, '0')}`,
      application_id: APPLICATION_ID,
      type: 2,
      version: 1,
      user: { id: account },
      context: 1,
      channel: { id: `9${account}`, type: 1 },
      data: {
        name: 'openkit',
        type: 1,
        options: [
          {
            name,
            type: 1,
            options: Object.entries(options).map(([option, value]) => ({
              name: option,
              type: 3,
              value,
            })),
          },
        ],
      },
    });
  }

  /** Delivers one body to Core, signed as Discord signs it unless the case forges something. */
  async deliver(core: Core, body: string, forgery: Forgery = {}): Promise<Reply> {
    const timestamp = String(Math.floor(Date.now() / 1000) - (forgery.ageSeconds ?? 0));
    const signed = forgery.applicationId
      ? body.replace(APPLICATION_ID, forgery.applicationId)
      : body;
    const { privateKey } = (forgery.signedBy ?? this).#keys;
    const signature = sign(null, Buffer.from(timestamp + signed), privateKey).toString('hex');
    return core.request('/api/channels/discord/interactions', {
      headers: {
        'content-type': 'application/json',
        'x-signature-ed25519': signature,
        'x-signature-timestamp': timestamp,
      },
      body: forgery.rewrite ? signed.replace(...forgery.rewrite) : signed,
    });
  }
}
