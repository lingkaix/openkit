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
  constructor({ code, data }) {
    // The rest of an error is free text, which does not belong into a log.
    super(`OpenKit answered with the error ${Number(code)}.`);
    this.code = code;
    this.data = data ?? {};
  }
}
/** Only a person can go on from here. */
class Stop extends Error {}

/** The request as it goes out. A repetition has the same bytes. */
const encode = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

/** Sends one request until there is an answer. */
async function call(method, params, signal = new AbortController().signal) {
  const body = encode(method, params);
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
    if (answer === 'ended') throw new Stop('OpenKit does not accept the key.');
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

/** A request has at most 64 KiB. A text that makes it larger is too long for OpenKit in any case. */
function fitting(message) {
  if (Buffer.byteLength(encode('message', message)) <= 64 * 1024) return message;
  return { ...message, text: Array.from(message.text).slice(0, 4001).join('') };
}

// ---- Telegram ----

/**
 * One request to Telegram. It has a `result` only if Telegram says that it did it, and `refused` with a
 * code only if Telegram says that it did not. Without both, nobody knows. `fault` can say why.
 */
async function telegram(method, body, signal = new AbortController().signal) {
  try {
    const response = await fetch(`${TELEGRAM_URL}/bot${TELEGRAM_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
    });
    const answer = await response.json();
    if (answer?.ok === true) return { result: answer.result };
    if (answer?.ok === false && Number.isInteger(answer.error_code))
      return { refused: answer.error_code, retryAfter: answer.parameters?.retry_after };
    return {};
  } catch (error) {
    return { fault: error.cause?.code };
  }
}

/** Telegram does not take the token. Another attempt with it could lock the account. */
class LoginRefused extends Stop {}
const LOGIN_REFUSED = [401, 404];
const NO_LOGIN = 'Telegram refused the token.';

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
  const { result, refused, fault } = await telegram('sendMessage', {
    chat_id: place,
    text: link ? `${text}\n${link}` : text,
    link_preview_options: { is_disabled: true },
  });
  if (Number.isInteger(result?.message_id)) return { result: 'sent', text: null };
  if (LOGIN_REFUSED.includes(refused)) return { result: 'not-sent', text: NO_LOGIN };
  // Too many requests, or no connection: nothing went out.
  if (refused === 429 || NEVER_CONNECTED.includes(fault)) return { result: 'not-sent', text: null };
  if (refused >= 400 && refused < 500)
    return { result: 'refused', text: `Telegram refused the message with code ${refused}.` };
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
    // A picture without words has an empty text. OpenKit decides what the person then hears.
    text: text ?? caption ?? '',
    time: new Date(date * 1000).toISOString(),
  };
}

// ---- One session ----

/** Carries messages both ways until the operator stops the program or the session is over. */
async function work(session) {
  const over = new AbortController();
  const signal = AbortSignal.any([over.signal, stopping.signal]);
  let report = 0;
  const status = (params, until) => {
    report += 1;
    return call('status', { session, report, ...params }, until);
  };

  let bot = null;
  let isWorking = false;
  let reportedAt = 0;
  /** Asks Telegram until it answers. As long as it does not, OpenKit hears that once a minute. */
  async function ask(method, body, isComplete) {
    for (let seconds = 1; ; seconds = Math.min(seconds * 2, 60)) {
      // After a fault the first answer comes at once, so that OpenKit soon hears that it is over.
      const question = isWorking ? body : { ...body, timeout: 0 };
      const { result, refused, retryAfter } = await telegram(method, question, signal);
      signal.throwIfAborted();
      if (isComplete(result)) {
        // The first question is who this bot is. OpenKit has to know that in each session.
        bot ??= result;
        if (!isWorking) {
          const name = bot.username ?? bot.first_name;
          await status({ state: 'ready', account: { id: String(bot.id), name } }, signal);
          log('Telegram works.');
        }
        isWorking = true;
        return result;
      }
      isWorking = false;
      if (LOGIN_REFUSED.includes(refused)) throw new LoginRefused(NO_LOGIN);
      if (Date.now() - reportedAt > 55_000) {
        reportedAt = Date.now();
        const text = `Telegram does not work${refused ? `, code ${refused}` : ''}.`;
        log(text);
        await status({ state: 'problem', text }, signal);
      }
      await wait(Math.min(retryAfter ?? seconds, 60) * 1000, undefined, { signal });
    }
  }

  async function receive() {
    await ask('getMe', {}, (result) => Number.isInteger(result?.id));
    let offset = 0;
    for (;;) {
      // This also confirms every update below the offset. Telegram hands out the others again.
      const question = { offset, timeout: 25, allowed_updates: ['message'] };
      const updates = await ask('getUpdates', question, Array.isArray);
      for (const { update_id, message } of updates) {
        // A place must reach one person, so messages of groups and of other bots stay out.
        if (message?.chat.type === 'private' && !message.from.is_bot) {
          try {
            await call('message', fitting({ session, ...incoming(bot, message) }), signal);
          } catch (error) {
            // OpenKit has decided about this one message, and the next one still counts.
            if (![-32005, -32700, -32600, -32601, -32602].includes(error.code)) throw error;
            log(`A message was not taken. ${error.message}`);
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
      if (!message) continue;
      if (message.number <= after) {
        // This copy has tried that number already. The next question says again how it went.
        await wait(1000, undefined, { signal });
        continue;
      }
      outcome = await deliver(message);
      after = message.number;
      if (outcome.text === NO_LOGIN) throw new LoginRefused(NO_LOGIN);
      // The App does not show how a send went, so only this log can tell the operator.
      if (outcome.result !== 'sent') log(outcome.text ?? `A send ended as ${outcome.result}.`);
    }
  }

  let reason = null;
  const end = (error) => {
    if (!signal.aborted) reason = error;
    over.abort();
  };
  // A message that is being sent is finished first, so its result is known.
  await Promise.all([receive().catch(end), send().catch(end)]);
  if (reason && !(reason instanceof LoginRefused)) throw reason;
  try {
    if (reason) await status({ state: 'problem', text: reason.message });
    // The orderly end: the last result, and the promise that this copy sends nothing more.
    await status({ state: 'stopped', after, outcome });
  } catch (error) {
    throw reason ?? error;
  }
  if (reason) throw reason;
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
    log(`The session is over. ${error.message}`);
    if (error.code === -32001 && error.data.replaced) break;
    if (error.code === -32006) await pause(30);
    else if (error.code === -32001 || error.code === -32005) await pause(1);
    // An unknown version or a wrong request: this program has to be changed.
    else break;
  }
}
log('Stopped.');
