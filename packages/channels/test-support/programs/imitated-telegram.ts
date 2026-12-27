import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type Sent = { readonly chat_id: string; readonly text: string };
/** `raw` replaces the whole answer, for example to leave it incomplete. */
type Answer = { readonly status: number; readonly body?: object; readonly raw?: string };

/** The part of the Telegram Bot API that the example uses, on the loopback address. */
export async function imitateTelegram() {
  const updates: { readonly update_id: number; readonly message: object }[] = [];
  let changed = Promise.withResolvers<void>();
  const telegram = {
    url: '',
    token: '100:invented-token',
    /** Every message that reached Telegram, also one without an answer. */
    sent: [] as Sent[],
    /** Answers a message of the bot. Null ends the connection after Telegram has the message. */
    answer: (_sent: Sent): Answer | null => ({ status: 200, body: { message_id: 900 } }),
    /** The status of every question for updates. */
    status: 200,
    write(message: object) {
      const update_id = 70 + updates.length;
      updates.push({
        update_id,
        message: {
          message_id: update_id - 60,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 7_000_000_007, type: 'private' },
          from: { id: 300, is_bot: false },
          ...message,
        },
      });
      changed.resolve();
      changed = Promise.withResolvers();
    },
    /** What Telegram would hand out from the beginning, because nothing below this is confirmed. */
    confirmed: 0,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
  const server = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await request.toArray()).toString());
    const reply = ({ status, body: result, raw }: Answer) =>
      response
        .writeHead(status, { 'Content-Type': 'application/json' })
        .end(
          raw ??
            JSON.stringify(
              status === 200 ? { ok: true, result } : { ok: false, error_code: status }
            )
        );
    const method = request.url!.replace(`/bot${telegram.token}/`, '');
    if (method === request.url) return reply({ status: 401 });
    if (method === 'getMe')
      return reply({ status: 200, body: { id: 100, is_bot: true, first_name: 'Helper' } });
    if (method === 'sendMessage') {
      telegram.sent.push(body);
      const answer = telegram.answer(body);
      return answer ? reply(answer) : request.socket.destroy();
    }
    if (telegram.status !== 200) return reply({ status: telegram.status });
    telegram.confirmed = Math.max(telegram.confirmed, body.offset);
    const open = () => updates.filter(({ update_id }) => update_id >= telegram.confirmed);
    while (body.timeout > 0 && open().length === 0 && !request.socket.destroyed)
      await Promise.race([changed.promise, once(response, 'close')]);
    return reply({ status: 200, body: open() });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  telegram.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return telegram;
}
