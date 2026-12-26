import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { ChannelOutcome, ChannelSend } from '@openkit/protocol/channel';
import { openConnection } from './connection.js';

/** The bundler writes both addresses into the file, so nothing at run time can send the token elsewhere. */
declare const DISCORD_API: string;
declare const DISCORD_GATEWAY: string;

/** 2,000 are permitted. Discord does not say if a character outside the basic range counts twice. */
const TEXT_LIMIT = 1000;
/** Discord resets the token of a bot after 1,000 new logins in 24 hours. */
const LOGINS_KEPT = 100;
const DIRECT_MESSAGES = 1 << 12;
const SUPPRESS_EMBEDS = 1 << 2;
const NORMAL_MESSAGES = [0, 19];
/** The close codes after which Discord wants no other attempt. */
const FINAL_CODES = [4004, 4010, 4011, 4012, 4013, 4014];
/** A code of our own. After 1000 or 1001 Discord would end the session, and it could not be resumed. */
const RECONNECT = 4900;
const NO_CONNECTION = 'no working connection to Discord';
/** Faults before there was a connection, so Discord cannot have the request. */
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

interface Application {
  readonly id: string;
  readonly name: string;
}
interface Gateway {
  readonly url: string;
  readonly session_start_limit: { readonly remaining: number; readonly reset_after: number };
}
interface Message {
  readonly id: string;
  readonly type: number;
  readonly channel_id: string;
  readonly guild_id?: string;
  readonly webhook_id?: string;
  readonly author: { readonly id: string; readonly bot?: boolean };
  readonly content: string;
  readonly timestamp: string;
}
/** What the program reads of the Gateway. Frames of other kinds have no effect. */
type Frame =
  | { readonly op: 10; readonly d: { readonly heartbeat_interval: number } }
  | { readonly op: 9; readonly d: boolean }
  | { readonly op: 1 | 7 | 11 }
  | ({ readonly op: 0; readonly s: number } & (
      | {
          readonly t: 'READY';
          readonly d: {
            readonly session_id: string;
            readonly resume_gateway_url: string;
            readonly user: { readonly username: string };
          };
        }
      | { readonly t: 'RESUMED' }
      | { readonly t: 'MESSAGE_CREATE'; readonly d: Message }
    ));

const openkit = openConnection();
const { secrets } = await openkit.start('discord', '1', true, TEXT_LIMIT);

function request(path: string, body?: object): Promise<Response> {
  const limit = AbortSignal.timeout(10_000);
  return fetch(`${DISCORD_API}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bot ${secrets.token}`,
      'User-Agent': 'DiscordBot (https://github.com/lingkaix/openkit, 1)',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
    // A message that is under way is finished, so that its result is known.
    signal: body ? limit : AbortSignal.any([limit, openkit.ended]),
  });
}

/** Pauses between attempts, longer after each one that failed. */
function pauses() {
  let seconds = 1;
  return {
    reset: () => {
      seconds = 1;
    },
    next: async () => {
      await wait(seconds * 1000);
      seconds = Math.min(seconds * 2, 60);
    },
  };
}

async function read<Body>(path: string): Promise<Body> {
  for (const pause = pauses(); ; await pause.next()) {
    const response = await request(path).catch(() => null);
    if (response?.status === 401) await openkit.end('login refused');
    // The answer can also break off while it is read.
    const body = response?.ok ? await response.json().catch(() => null) : null;
    if (body) return body as Body;
    await openkit.problem(NO_CONNECTION);
    const seconds = Number(response?.headers.get('retry-after'));
    if (response?.status === 429 && seconds > 0) await wait(seconds * 1000);
  }
}

/** The address for a new login, as soon as Discord and OpenKit permit one. */
async function mayLogIn(account: string): Promise<string> {
  for (;;) {
    const { url, session_start_limit: limit } = await read<Gateway>('/gateway/bot');
    if (limit.remaining >= LOGINS_KEPT) {
      await openkit.call('login', { account });
      return url;
    }
    await openkit.problem('login budget used, waiting until the reset');
    await wait(Math.max(limit.reset_after, 1000));
  }
}

async function send({ number, place, text, link }: ChannelSend): Promise<ChannelOutcome> {
  const nonce = createHash('sha256').update(`${openkit.session}:${number}`).digest('hex');
  let response: Response;
  try {
    response = await request(`/channels/${encodeURIComponent(place)}/messages`, {
      content: link ? `${text}\n${link}` : text,
      nonce: nonce.slice(0, 24),
      enforce_nonce: true,
      allowed_mentions: { parse: [] },
      flags: SUPPRESS_EMBEDS,
    });
  } catch (error) {
    const code = ((error as Error).cause as { code?: string } | undefined)?.code;
    return { result: code && NOT_CONNECTED.has(code) ? 'not-sent' : 'unknown', text: null };
  }
  const { status } = response;
  if (response.ok) return { result: 'sent', text: null };
  if (status === 401) void openkit.end('login refused');
  if (status === 401 || status === 429) return { result: 'not-sent', text: null };
  if (status >= 400 && status < 500)
    return { result: 'refused', text: `Discord refused the message with status ${status}` };
  return { result: 'unknown', text: null };
}

const application = await read<Application>('/applications/@me');

/** The session at Discord, which a new connection can resume without a new login. */
const state: {
  resumable: { readonly id: string; readonly url: string } | null;
  sequence: number | null;
} = { resumable: null, sequence: null };
let account = { id: application.id, name: application.name };

function receive(message: Message) {
  if (
    message.guild_id !== undefined ||
    message.webhook_id !== undefined ||
    message.author.bot ||
    !NORMAL_MESSAGES.includes(message.type)
  )
    return;
  openkit.receive({
    id: `${application.id}:${message.id}`,
    place: message.channel_id,
    sender: message.author.id,
    text: message.content,
    time: new Date(message.timestamp).toISOString(),
  });
}

/** Discord names the address of its Gateway in an answer, and the token goes there. */
function isGateway(address: string): boolean {
  const known = new URL(DISCORD_GATEWAY);
  const named = URL.parse(address);
  return (
    named?.protocol === known.protocol &&
    (named.host === known.host || named.host.endsWith(`.${known.host}`))
  );
}

/** Holds one connection to the Gateway until it ends. */
function holdGateway(url: string): Promise<{ readonly code: number; readonly worked: boolean }> {
  return new Promise((resolve) => {
    // The process ends soon, and nothing follows on this.
    if (openkit.ended.aborted) return;
    const socket = new WebSocket(`${url}?v=10&encoding=json`);
    let worked = false;
    let isAnswered = true;
    let beat: NodeJS.Timeout | undefined;
    const giveUp = () => end(RECONNECT);
    const end = (code: number) => {
      clearTimeout(beat);
      openkit.ended.removeEventListener('abort', giveUp);
      // A dead connection never confirms its end, so nothing waits for that.
      socket.close(RECONNECT);
      resolve({ code, worked });
    };
    const say = (op: number, d: unknown) => socket.send(JSON.stringify({ op, d }));
    const heartbeat = (interval: number) => {
      if (!isAnswered) return end(RECONNECT);
      isAnswered = false;
      say(1, state.sequence);
      beat = setTimeout(heartbeat, interval, interval);
    };
    openkit.ended.addEventListener('abort', giveUp);
    beat = setTimeout(giveUp, 20_000);
    socket.onclose = ({ code }) => end(code);
    socket.onmessage = ({ data }) => {
      const frame: Frame = JSON.parse(data);
      if (frame.op === 10) {
        const { heartbeat_interval: interval } = frame.d;
        clearTimeout(beat);
        beat = setTimeout(heartbeat, interval * Math.random(), interval);
        if (state.resumable)
          say(6, { token: secrets.token, session_id: state.resumable.id, seq: state.sequence });
        else
          say(2, {
            token: secrets.token,
            intents: DIRECT_MESSAGES,
            properties: { os: process.platform, browser: 'openkit', device: 'openkit' },
          });
      } else if (frame.op === 11) isAnswered = true;
      else if (frame.op === 1) say(1, state.sequence);
      else if (frame.op === 7) end(RECONNECT);
      else if (frame.op === 9) {
        if (!frame.d) state.resumable = null;
        end(RECONNECT);
      } else if (frame.op === 0) {
        state.sequence = frame.s;
        if (frame.t === 'MESSAGE_CREATE') receive(frame.d);
        else if (frame.t === 'READY' || frame.t === 'RESUMED') {
          if (frame.t === 'READY') {
            state.resumable = { id: frame.d.session_id, url: frame.d.resume_gateway_url };
            account = { id: application.id, name: frame.d.user.username };
          }
          worked = true;
          void openkit.ready(account);
        }
      }
    };
  });
}

void openkit.sendMessages(send);
for (const pause = pauses(); ; ) {
  if (!state.resumable) state.sequence = null;
  const address = state.resumable?.url ?? (await mayLogIn(account.id));
  if (!isGateway(address)) await openkit.end('Discord gave an unknown address');
  const { code, worked } = await holdGateway(address);
  if (FINAL_CODES.includes(code))
    await openkit.end(
      code === 4004 ? 'login refused' : `Discord closed for good with code ${code}`
    );
  if (worked) pause.reset();
  else {
    await openkit.problem(NO_CONNECTION);
    await pause.next();
  }
}
