---
status: Accepted
---
# Connect A Chat System With Your Own Program

OpenKit exchanges messages with people through **channels**. This page is for a person or an agent who wants a channel on a chat system that OpenKit does not support. You write a small program that stands between the two. It runs wherever you want, and nothing in OpenKit changes for it. The page is complete: it needs no other document and no source code of OpenKit.

## What The Program Does

The program has two tasks:

- **Incoming:** when a person writes on the chat system, the program hands the message to OpenKit.
- **Outgoing:** the program asks OpenKit what to send, sends it, and says how that went.

It does both with one web address of OpenKit and four methods: `initialize`, `status`, `message` and `next`. OpenKit never calls the program, so the program needs no public address.

OpenKit does the rest: who may use the channel, what a message starts, what goes out, protection against repeats, and the switch in the App. The program never sees a Workspace, a Thread or a Token of OpenKit. It only sees the texts, and perhaps a link.

These words have one meaning on this page:

| Word | Meaning |
|---|---|
| Platform | The chat system on the other side |
| Connection | The entry in OpenKit for one account on the platform, with one key |
| Copy | One running process of your program |
| Session | One start of a copy, named by a random UUID |
| Place | Where a message goes on the platform, for example the ID of a chat with one person |
| Sender | Who wrote a message, as an ID of the platform |
| Account | The account on the platform that the program uses, for example a bot |

## Set Up The Connection

1. In the App, open **My channels** and press **Add connection**. Give it a name and choose who manages it. A personal connection serves only you. A connection for a Workspace needs the permission to configure that Workspace, and one for the Server needs an administrator.
2. OpenKit shows the **key** of the connection once. Put it where only your program can read it, see [Keep the key](#keep-the-key).
3. Start your program with the web address of OpenKit and the key, and wait until the App shows that it is ready. **Do this before you ask for a code:** when the program names its account for the first time or names another one, a code from before is no longer valid.
4. In **My channels**, press **Open channel**. Choose this connection and the Workspaces whose requests the channel brings you. A channel leads to your inbox. It cannot lead to an agent yet, so a normal message from outside starts no work. Its sender gets a short answer that says so, normally at most once an hour for one place of this connection.
5. OpenKit shows a code that is valid for ten minutes. Send the code to the account on the platform, as a normal message and with nothing else in it. Your program hands it in like every other message. The App then shows which place and sender it came from. Press **Confirm account** only if this is you.

If your program only sends and has no incoming side, step 5 is the other way round: you enter the place in the App when you open the channel, OpenKit sends the code there through your program, and you press **Enter confirmation code** in the App once it has arrived. Tell the users of such a program what a place looks like.

## One Request

Each request is an HTTP `POST` to `/api/channels/program` under the web address of OpenKit. The body is one JSON-RPC 2.0 message in UTF-8, and the response holds its answer.

```http
POST /api/channels/program HTTP/1.1
Host: openkit.example
Authorization: Bearer <key>
Content-Type: application/json
```

- The key stands only in this header, never in the address or the body.
- Use HTTPS. Plain HTTP is only for the same machine or a network that you trust. Do not follow a redirect, because the key would go along.
- `id` is a text of up to 64 characters or a whole number. It connects an answer with its request and has no other effect. A request without an `id` and several requests in one body are refused.
- A body has at most 64 KiB.
- All fields on this page are required. Where a field can be `null`, it still has to be there. An unknown field in a request is refused, except inside `program`, `account` and `capabilities`. Ignore fields in an answer that you do not know.
- HTTP status 200 carries every answer of the protocol, also an error. HTTP status 401 says that OpenKit does not accept the key: it is wrong or replaced, or the person who holds it may no longer use the connection. Every other status says that OpenKit has not answered the request, for example because an administrator has turned this address off, because OpenKit is not available at the moment, or because of something in between.

## The Four Methods

The examples belong together: one session, from its start to its end. Their `id` gives the order: 1, 2, `event`, 4, 5, 6, 7. So the report of a problem with the `id` 6 comes after the message is sent, although this page shows it earlier.

### `initialize`: Start A Session

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": 1,
    "session": "0d60c12a-ed2f-478d-922d-71360b48dea4",
    "replaces": null,
    "program": {
      "name": "bridge",
      "version": "1.2"
    },
    "capabilities": {
      "input": true,
      "textLimit": 2000
    }
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": 1,
    "capabilities": {
      "input": true,
      "textLimit": 2000
    },
    "settings": {},
    "secrets": {}
  }
}
```

- `session` is a new random UUID for each start of a copy. It stands in every later request. It is not a secret.
- `replaces` is `null` at first. [Start and takeover](#start-and-takeover) says when it is not.
- `program` names your program and its version. The App does not show it.
- `input` says whether the program hands in messages.
- `textLimit` is the number of characters that the program can send in one message, at least 160. OpenKit counts Unicode code points. If the platform counts in another way, name a smaller number. More than 4,000 counts as 4,000, and the answer holds the number that is valid.
- `settings` and `secrets` in the answer are always empty for your own program. It has its own configuration.

### `status`: Report The State

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "status",
  "params": {
    "session": "0d60c12a-ed2f-478d-922d-71360b48dea4",
    "report": 1,
    "state": "ready",
    "account": {
      "id": "bot-1",
      "name": "Team bot"
    }
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {}
}
```

- `report` is a whole number that is higher for each new report of the session, beginning with 1.
- Report `ready` with the account after each start, as soon as the platform works. `account.id` has at most 256 characters and never changes for the same account.
- A connection that has never named its account can use `message` and `next` directly after `initialize`, without any `status`.
- A connection that has named its account once must name it again in each session, with `ready`. Until then `next` answers with `{ "send": null }` and `message` with the error `later`.
- So `ready` before the first `message` and the first `next` is always right. It is also the only way in which OpenKit sees by itself that the account has changed.

When the platform does not work, say so once a minute, each time with a higher `report`, and do not ask for messages meanwhile. They then wait in OpenKit and not in your program. The people who manage the connection see the text in the App, until the next `ready`: use a fixed sentence without secrets and without words of a person. After this report `next` answers with `{ "send": null }` and `message` with the error `later`. When the platform works again, report `ready` with the account, and only then go on.

```json
{
  "jsonrpc": "2.0",
  "id": 6,
  "method": "status",
  "params": {
    "session": "0d60c12a-ed2f-478d-922d-71360b48dea4",
    "report": 2,
    "state": "problem",
    "text": "The platform is unavailable."
  }
}
```

If the platform refuses the login, whether you ask it for messages or send one, finish the open message, report the problem once, and then [end in order](#the-orderly-end). Do not try again by yourself. Repeated attempts can lock the account.

### `message`: Hand In What A Person Wrote

```json
{
  "jsonrpc": "2.0",
  "id": "event",
  "method": "message",
  "params": {
    "session": "0d60c12a-ed2f-478d-922d-71360b48dea4",
    "id": "bot-1/chat-9/12",
    "place": "chat-9",
    "sender": "person-3",
    "text": "What is left to review?",
    "time": "2026-12-25T13:00:00.021Z"
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": "event",
  "result": {}
}
```

- `id` names this message for ever on this connection. The same `id` starts work at most once, also in another session or from another copy. **If the platform numbers its messages for each chat or for each account, put the account and the chat into the `id`,** as in the example. Otherwise the first messages after a change of the account meet the numbers of the old one and are lost. An edited message is a message of its own with its own `id`.
- `place` and `sender` are texts that only your program understands. They, and `id`, have at most 256 characters.
- **A place must reach one person.** Leave out groups, and messages of bots. Take the sender from what the platform has verified, never from the text.
- `text` is exactly what the person wrote, without a change. Do not trim it: it can be a code. A text of more than 4,000 characters starts no work, and OpenKit tells a person with an open channel so. If a text would make the request larger than 64 KiB, cut it to 4,001 characters.
- `time` is when the message was written, as the platform says it, in UTC with `Z` at the end. Never use the time at which your program got it.
- Fill in only what the platform sent, so that two copies of your program build the same request for the same message.

The answer `{}` says that OpenKit has decided about the message. It does not say that work has started, and a channel to an inbox starts none. OpenKit can send the person one sentence with the reason. It comes with `next` like every other message, but not after each message: some of these sentences normally come at most once an hour for one place of this connection. The hour starts again when OpenKit starts again. Your program does nothing about that.

**Confirm a message to the platform only after this answer.** A message that you confirm before can be lost. If the platform wants a confirmation earlier, store the message first.

OpenKit reads only text. When a person sends a picture without words, hand it in with an empty `text`. OpenKit then tells a person with an open channel that it reads only text. When a picture has words, hand in the words. The picture is left out.

### `next`: Get What To Send

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "next",
  "params": {
    "session": "0d60c12a-ed2f-478d-922d-71360b48dea4",
    "after": 0,
    "outcome": null
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "result": {
    "send": {
      "number": 1,
      "place": "chat-9",
      "text": "One draft.",
      "link": null
    }
  }
}
```

- `send` is the next message, or `null` when there is none. OpenKit waits for a message before it answers, for at most 30 seconds. Give the request more time than that, and ask again at once. Ask only one `next` at a time: while one waits, a second one gets the error `later`.
- Send `text` to `place`. If `link` is not `null`, add a line break and the link. Together they keep within `textLimit`. The text of the example is one of an agent, and such a text can contain Markdown. An inbox sends one fixed sentence. It comes with a link to the App if OpenKit has a public address and the whole link still fits within `textLimit` after the sentence and the line break. Otherwise `link` is `null`.
- Switch off what the platform would do with the text by itself, for example naming other people or loading a preview of the link.

Then report the result with the next question. `after` is the number of the message, and `outcome` says how it went:

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "next",
  "params": {
    "session": "0d60c12a-ed2f-478d-922d-71360b48dea4",
    "after": 1,
    "outcome": {
      "result": "sent",
      "text": null
    }
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "result": {
    "send": null
  }
}
```

| `result` | When | What OpenKit does |
|---|---|---|
| `sent` | The platform accepted the message | It is done |
| `not-sent` | It is certain that nothing went out, for example because there was no connection | It offers the message again after a pause, with a new number. It does so only a few times, and only while the message may still go to this place. |
| `refused` | The platform will not take this message or this place | It records the result and does not offer this message again. The channel stays open, and other messages for this place can follow. |
| `unknown` | Perhaps it went out, for example because the connection broke after the request | It records the result and does not offer this message again |

- **Send each number at most once.** If `next` brings a number again, do not send it: report its known result with the next question. Never send a number that is lower than the last one. Never repeat a message by yourself, also not after an error. If you are not certain that nothing went out, the result is `unknown`.
- Decide by what the answer of the platform means, not by its HTTP status alone. Some platforms answer with status 200 and say inside that they refused the message. `sent` needs an answer that clearly says so, and `refused` too. An answer that is incomplete or not readable is `unknown`.
- `outcome.text` is `null` or a short reason. The App shows neither the result nor this text. So write a send that did not work to the log of your program, as a fixed sentence without the text and the place. If the platform refuses a place for good, its owner has to close the channel in the App.
- At the start `after` is 0 and `outcome` is `null`. Later, both stay as they are until the next message is finished.
- Numbers grow, but there can be gaps.
- `session` and `number` together name one attempt for all time. If the platform accepts a key against double messages, make it from both, for example from the beginning of a digest.
- If a send can take longer than a minute, report `status` once a minute meanwhile.

## Start And Takeover

Only one session of a connection works at a time. OpenKit starts a new one only when `replaces` names the last one. So two copies can never both get messages, and an old copy cannot come back unnoticed.

A copy that does not know the last session sends `null`. If there was one before, it gets this error, and nothing has changed:

```json
{
  "jsonrpc": "2.0",
  "id": 9,
  "error": {
    "code": -32002,
    "message": "session_exists",
    "data": {
      "session": "0d60c12a-ed2f-478d-922d-71360b48dea4",
      "active": true
    }
  }
}
```

- If `active` is `false`, the other copy has said `stopped` or has been silent for a while. You may replace it. Send `initialize` again with the same `session`, and with `data.session` in `replaces`.
- If `active` is `true`, another copy works. Wait 30 seconds and ask again, or stop. Replace it only when the person who runs the program says so, and only once.

`active` is advice and no proof. A copy that was silent for too long can still run. When it asks again, it hears that another copy works now, and gets nothing more.

A copy that ends without a word counts as active for about 90 seconds more. A session goes on when OpenKit restarts.

## Repeat After A Lost Answer

If no answer came, send **exactly the same request again**, as often as needed and with growing pauses. It has one effect. This is also right after a restart of OpenKit.

| Method | What names the request | The same again |
|---|---|---|
| `initialize` | `session` | The same answer, as long as the session is not over |
| `status` | `report`, within its session | `{}`, if it was the last report. A lower number is refused, also with the same content. |
| `message` | `id`, for the whole connection and across all its sessions | `{}`, and no second effect. The `session` may be another one, everything else must be the same. |
| `next` | `after`, within its session | The open message again, if it may still go to this place. Otherwise `null` or a new message. |

The same name with other content is refused with `id_conflict`, and nothing is done.

## The Orderly End

Before a normal end, for example for an update of the program:

1. Take no new message of the platform.
2. Finish the message that is being sent, so that you know its result. If you cannot know it, the result is `unknown`.
3. Report `stopped` with the last number and its result, or with 0 and `null` when there was none.
4. Send nothing more, also when a waiting `next` still brings a message.

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "status",
  "params": {
    "session": "0d60c12a-ed2f-478d-922d-71360b48dea4",
    "report": 3,
    "state": "stopped",
    "after": 1,
    "outcome": {
      "result": "sent",
      "text": null
    }
  }
}
```

`stopped` is the last report of the session. An open message with a higher number then counts as not sent, because you have promised not to send it. The next session can get it with a new number, if it may still go to this place.

Without `stopped`, for example after a crash, the message stays open. A program that has stored its session can go on with it. It gets the same number again only if the message may still go to this place. Otherwise OpenKit records the message as `unknown`, and the program gets no message or another one with a new number. If your program gets the same number and does not know whether it has sent it, the result is `unknown`. When a new session replaces the old one, OpenKit records the open message as `unknown` and does not offer it again.

## What To Do After Each Error

An error stands in `error` of the answer. It has a `code`, a `message`, and for some codes `data`:

```json
{
  "jsonrpc": "2.0",
  "id": 8,
  "error": {
    "code": -32001,
    "message": "session_ended",
    "data": {
      "replaced": false
    }
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 11,
  "error": {
    "code": -32004,
    "message": "later",
    "data": {
      "retryAfterSeconds": 1
    }
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 17,
  "error": {
    "code": -32602,
    "message": "Invalid params",
    "data": {
      "field": "time"
    }
  }
}
```

| Code | `message` | Meaning | What the program does |
|---|---|---|---|
| -32001 | `session_ended` | The session is over | If `data.replaced` is `true`, another copy works now: stop, and do not start again by yourself. Otherwise start a new session, then hand in each message again that you have not confirmed. |
| -32002 | `session_exists` | Not started, another session was the last one | See [Start and takeover](#start-and-takeover) |
| -32003 | `version_not_supported` | OpenKit does not speak this `protocolVersion`. `data.supported` names the ones that it speaks. | Stop. The program has to be changed. |
| -32004 | `later` | OpenKit cannot decide now, the account is not named yet, the last report was a `problem`, or an earlier `next` of this session still waits | Send the same request again after `data.retryAfterSeconds` |
| -32005 | `id_conflict` | This ID already stands for something else. `data.field` names the field. | After `message`: write the code to the log, confirm the message to the platform and go on. After another method the program has a fault: start a new session. |
| -32006 | `connection_off` | A person has switched the connection off, or it is no longer permitted | Wait 30 seconds, then start a new session |
| -32700 | Free text | The body is not JSON | Do not repeat it. After `message`: write the code to the log, confirm the message to the platform and go on. After another method the program has a fault. |
| -32600 | Free text | The form of the request is wrong, it is larger than 64 KiB, or it is a `message` in a session without `input` | As after -32700 |
| -32601 | Free text | There is no such method | As after -32700 |
| -32602 | Free text | A field is wrong. `data.field` names it, for example `time` when it is more than five minutes ahead. | As after -32700 |
| -32603 | Free text | A fault in OpenKit | Send the same request again after a growing pause |

| Without an error in the answer | What the program does |
|---|---|
| HTTP status 401 | Stop. A person has to check in the App whether the key was replaced and whether its holder may still use the connection. |
| Any other HTTP status than 200, no connection, no answer in time, or no JSON | Send the same request again after a growing pause |

So an error leads to one of four acts: start a new session, wait, drop one message, or stop. If a service manager starts your program, let it start again only after a crash, and not after one of these stops.

## Another Account

When the program speaks through another account than before, every channel of the connection waits until its owner confirms it again. This is needed, because the same place can reach another person there. The same holds when a connection that worked without naming an account names one for the first time. With `status`, OpenKit sees the change by itself. If your program does not report `status`, choose **Declare account change** in the actions of the connection in **My channels**.

## Whom You Trust

The program says who wrote a message. So whoever runs it, or has its key, can write in the name of every person who has confirmed a channel on it, and can read what goes there. The limits stay: a personal connection serves only its owner, a Workspace connection only that Workspace, and no message can approve a request. Connect only a program whose code and operator you trust, and say to the people on it who runs it.

## Keep The Key

- The key opens only the four methods of this connection, nothing else in OpenKit. That is enough to write in the name of others, so treat it like a password.
- OpenKit shows it once and keeps only a digest of it. Put it into a file that only the account of the program can read, or into the secret store of your platform. Do not put it on a command line, in an address, in the source code or in a chat.
- Write neither a key nor the text of a message to a log. Of an error of OpenKit write only the `code`, because `message` and `field` can hold free text. Take care with errors of an HTTP library: some print the address, and some platforms want their token in it.
- **If the key is lost or somebody else has seen it,** choose **Replace key** in the actions of the connection in **My channels**. The old key ends at once, together with the session and a waiting question. The running program gets HTTP status 401 and stops. Enter the new key and start it again. The channels stay confirmed.
- A new key also locks out a forgotten old copy of the program. Switching the connection off does not: after it is on again, an old copy goes on.

## What Can Still Go Wrong

- OpenKit cannot call back a message that a copy has already got. If another copy takes over at that moment, the first one can still send it. OpenKit then records `unknown` and does not give it to the new copy.
- A message can be `unknown` although nobody sent it, when the answer was lost and the program crashed. OpenKit prefers this to a double message.
- An old deployment of your program that is started again takes over when the newer one has been silent for about 90 seconds. If you cannot stop it, make a new key.

## A Complete Example

This program connects a bot of Telegram. It needs Node.js 24 or newer and no other package. Save it as `telegram.mjs`.

It is also the form for every other platform. The parts "OpenKit", "One session" and "Sessions" follow the rules of this page and stay the same, with three exceptions: the name of the program and its `textLimit` in `start`, and the functions `ask` and `receive`. These, and the part "Telegram", belong to the platform. [For another platform](#for-another-platform) says what to put there.

We tested connecting, confirming the account, answering a normal message, replacing the key and delivering inbox notices across a restart with a real OpenKit and an imitated Telegram. The rest was tested against imitations of both. It was not run against Telegram itself.

```js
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
```

First make an empty file that only your account can read:

```sh
touch telegram.env
chmod 600 telegram.env
```

Then write the three values into it with an editor:

```text
OPENKIT_URL=https://openkit.example
OPENKIT_KEY=the key that OpenKit showed
TELEGRAM_TOKEN=the token of the bot
```

Start the program:

```sh
node --env-file=telegram.env telegram.mjs
```

End it with Ctrl+C or `SIGTERM`: it finishes the open message and reports `stopped`. To replace a copy that still works, add `--take-over` once.

### For Another Platform

Replace what belongs to the platform and keep the rest. In `receive`, keep how it treats an error of `message`. You need answers to four questions:

- **Who am I:** the ID and the name of the account, asked at each start.
- **What came in:** how you get messages, and how you confirm one after OpenKit has answered. Telegram takes an `offset` for this. A platform that pushes messages over an open connection often has no confirmation. Then keep a message until OpenKit has answered, and ask the platform after a new start for what came meanwhile, if it can tell.
- **Send:** one message, with one of the four results. Decide for each answer of the platform what is certain.
- **Limits:** the length of a text and how the platform counts it, and how often you may send.

Before you use it, try these cases: a message in and one out, the same message twice, a lost connection in the middle of a send, a refused login, a second copy, an orderly end while a message waits, and a wrong key.

## What You Can Rely On

The web address, the header with the key, the four methods with their fields, limits, results and errors, and the rules for start, repeat, takeover and end stay as they are for `protocolVersion` 1. A change that breaks a program needs a new version.

These can change: the times on this page, except that `next` answers within 30 seconds, the pages in the App, and how OpenKit runs its own programs for other platforms.
