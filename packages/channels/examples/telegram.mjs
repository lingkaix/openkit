// Connects one Telegram bot to OpenKit. It needs Node.js 24 or newer and no other package.
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const { OPENKIT_URL, OPENKIT_KEY, TELEGRAM_TOKEN } = process.env;
const TELEGRAM_URL = process.env.TELEGRAM_URL ?? 'https://api.telegram.org';
if (!OPENKIT_URL || !OPENKIT_KEY || !TELEGRAM_TOKEN)
  throw new Error('OPENKIT_URL, OPENKIT_KEY and TELEGRAM_TOKEN are required');

/** Fixed sentences and numbers only: never a key, an address with a token, or the text of a message. */
const log = (sentence) => console.log(new Date().toISOString(), sentence);

const stopping = new AbortController();
for (const name of ['SIGINT', 'SIGTERM'])
  process.once(name, () => {
    stopping.abort();
    // OpenKit or Telegram may not answer any more. An open message is then "unknown".
    setTimeout(() => process.exit(1), 45_000).unref();
  });
const pause = (seconds) =>
  wait(seconds * 1000, undefined, { signal: stopping.signal }).catch(() => {});

// ---- OpenKit ----

/** OpenKit answered with an error, and the same request would get it again. */
class Refused extends Error {
  constructor({ code, message, data }) {
    super(`${code} ${message}`);
    this.code = code;
    this.data = data ?? {};
  }
}
/** Only a person can go on from here. */
class Stop extends Error {}

/** Sends one request until there is an answer. A repetition is exactly the same request. */
async function call(method, params, signal = new AbortController().signal) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  for (let seconds = 1; ; seconds = Math.min(seconds * 2, 30)) {
    let answer = null;
    try {
      const response = await fetch(new URL('/api/channels/program', OPENKIT_URL), {
        method: 'POST',
        headers: { Authorization: `Bearer ${OPENKIT_KEY}`, 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      });
      if (response.status === 401) answer = 'ended';
      if (response.status === 200) answer = await response.json();
    } catch {
      // No connection, no answer in time, or no JSON: the request may still have had its effect.
    }
    signal.throwIfAborted();
    if (answer === 'ended') throw new Stop('The key has ended. Enter the new one.');
    if (answer?.result) return answer.result;
    const error = answer?.error;
    if (error && error.code !== -32603 && error.code !== -32004) throw new Refused(error);
    if (!error) log('OpenKit cannot be reached.');
    await wait((error?.data?.retryAfterSeconds ?? seconds) * 1000, undefined, { signal });
  }
}

/** The operator may say once that this copy takes over from one that still works. */
let takeOver = process.argv.includes('--take-over');

/** Starts a new session, when no other copy works on this connection. */
async function start() {
  const session = randomUUID();
  let replaces = null;
  while (!stopping.signal.aborted) {
    try {
      const params = {
        protocolVersion: 1,
        session,
        replaces,
        program: { name: 'telegram-example', version: '1' },
        // Telegram takes 4,096 characters and counts in its own way, so the limit stays far below.
        capabilities: { input: true, textLimit: 2000 },
      };
      const { capabilities } = await call('initialize', params, stopping.signal);
      if (!capabilities.input) throw new Stop('OpenKit takes no messages from this connection.');
      return session;
    } catch (error) {
      if (error.code !== -32002) throw error;
      if (error.data.active && !takeOver) {
        log('Another copy works on this connection. Waiting. --take-over replaces it.');
        await pause(30);
      } else {
        replaces = error.data.session;
        takeOver = false;
      }
    }
  }
  return null;
}

// ---- Telegram ----

/** One request to Telegram. Status 0 says that no answer came, and `fault` then says why. */
async function telegram(method, body, signal = new AbortController().signal) {
  try {
    const response = await fetch(`${TELEGRAM_URL}/bot${TELEGRAM_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
    });
    return { status: response.status, answer: await response.json().catch(() => null) };
  } catch (error) {
    return { status: 0, answer: null, fault: error.cause?.code };
  }
}

/** Without a connection Telegram cannot have the message. */
const NEVER_CONNECTED = [
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
];

/** Sends one message once, and says what is certain about it. */
async function deliver({ place, text, link }) {
  const { status, fault } = await telegram('sendMessage', {
    chat_id: place,
    text: link ? `${text}\n${link}` : text,
    link_preview_options: { is_disabled: true },
  });
  if (status === 200) return { result: 'sent', text: null };
  // Too many requests, or a token that Telegram does not take: nothing went out.
  if ([401, 404, 429].includes(status) || NEVER_CONNECTED.includes(fault))
    return { result: 'not-sent', text: null };
  if (status >= 400 && status < 500)
    return { result: 'refused', text: `Telegram refused the message with status ${status}.` };
  // Telegram may have it. Never send it again.
  return { result: 'unknown', text: null };
}

/** What OpenKit gets of a Telegram message: only what Telegram sent, so a repetition is the same. */
function incoming(bot, { message_id, chat, from, date, text, caption }) {
  return {
    // Telegram numbers the messages of each chat, and a chat has another history with another bot.
    id: `${bot.id}/${chat.id}/${message_id}`,
    place: String(chat.id),
    sender: String(from.id),
    // A picture without words has an empty text. OpenKit tells the person that it reads only text.
    text: Array.from(text ?? caption ?? '')
      .slice(0, 4001)
      .join(''),
    time: new Date(date * 1000).toISOString(),
  };
}

// ---- One session ----

/** Carries messages both ways until the operator stops the program or the session is over. */
async function work(session) {
  const over = new AbortController();
  const signal = AbortSignal.any([over.signal, stopping.signal]);
  let report = 0;
  const status = (params) => {
    report += 1;
    return call('status', { session, report, ...params }, signal);
  };

  let bot = null;
  let isWorking = false;
  let reportedAt = 0;
  /** Asks Telegram until it answers. As long as it does not, OpenKit hears that once a minute. */
  async function ask(method, body) {
    for (let seconds = 1; ; seconds = Math.min(seconds * 2, 60)) {
      // After a fault the first answer comes at once, so that OpenKit soon hears that it is over.
      const question = isWorking ? body : { ...body, timeout: 0 };
      const { status: code, answer } = await telegram(method, question, signal);
      signal.throwIfAborted();
      if (code === 200 && answer) {
        // The first question is who this bot is. OpenKit has to know that in each session.
        bot ??= answer.result;
        if (!isWorking) {
          const name = bot.username ?? bot.first_name;
          await status({ state: 'ready', account: { id: String(bot.id), name } });
          log('Telegram works.');
        }
        isWorking = true;
        return answer.result;
      }
      isWorking = false;
      if (code === 401 || code === 404) {
        await status({ state: 'problem', text: 'Telegram refused the token.' });
        // Another attempt with the same token could lock the account.
        throw new Stop('Telegram refused the token.');
      }
      if (Date.now() - reportedAt > 55_000) {
        reportedAt = Date.now();
        log(`Telegram does not work, status ${code}.`);
        await status({ state: 'problem', text: `Telegram does not work, status ${code}.` });
      }
      const asked = answer?.parameters?.retry_after ?? seconds;
      await wait(Math.min(asked, 60) * 1000, undefined, { signal });
    }
  }

  async function receive() {
    await ask('getMe', {});
    let offset = 0;
    for (;;) {
      // This also confirms every update below the offset. Telegram hands out the others again.
      const updates = await ask('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message'],
      });
      for (const { update_id, message } of updates) {
        // A place must reach one person, so messages of groups and of other bots stay out.
        if (message?.chat.type === 'private' && !message.from.is_bot) {
          try {
            await call('message', { session, ...incoming(bot, message) }, signal);
          } catch (error) {
            // OpenKit has decided about this one message, and the next one still counts.
            if (![-32005, -32600, -32601, -32602].includes(error.code)) throw error;
            log(`OpenKit refused a message: ${error.message} ${error.data.field ?? ''}`);
          }
        }
        offset = update_id + 1;
      }
    }
  }

  let after = 0;
  let outcome = null;
  async function send() {
    let isReported = true;
    for (;;) {
      signal.throwIfAborted();
      // While Telegram does not work, messages wait in OpenKit. A result is still reported at once.
      if (isReported && !isWorking) {
        await wait(1000, undefined, { signal });
        continue;
      }
      const { send: message } = await call('next', { session, after, outcome }, signal);
      isReported = message === null;
      if (message) {
        outcome = await deliver(message);
        after = message.number;
      }
    }
  }

  let reason = null;
  const end = (error) => {
    if (!signal.aborted) reason = error;
    over.abort();
  };
  // A message that is being sent is finished first, so its result is known.
  await Promise.all([receive().catch(end), send().catch(end)]);
  if (reason) throw reason;
  // The orderly end: the last result, and the promise that this copy sends nothing more.
  report += 1;
  await call('status', { session, report, state: 'stopped', after, outcome });
}

// ---- Sessions, one after the other ----

while (!stopping.signal.aborted) {
  try {
    const session = await start();
    if (session) await work(session);
  } catch (error) {
    if (stopping.signal.aborted) break;
    if (error instanceof Stop) {
      log(error.message);
      break;
    }
    if (!(error instanceof Refused)) throw error;
    log(`OpenKit ended the session: ${error.message}`);
    if (error.code === -32001 && error.data.replaced) break;
    if (error.code === -32006) await pause(30);
    else if (error.code === -32001 || error.code === -32005) await pause(1);
    // An unknown version or a wrong request: this program has to be changed.
    else break;
  }
}
log('Stopped.');
