import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  type Core,
  endsWhenItsCaseEnds,
  ok,
  type Person,
  requireNothingInternal,
} from './core-process.js';

/** The input of one operation or Tool. */
export type Issue = Readonly<Record<string, unknown>>;

const clients = new Set<Client>();
const closedClients = new WeakSet<Client>();

async function closeOne(client: Client): Promise<void> {
  if (closedClients.has(client)) return;
  closedClients.add(client);
  clients.delete(client);
  await client.close().catch(() => undefined);
}

/** Ends every connection that this file opened. */
export async function closeAgents(): Promise<void> {
  await Promise.all([...clients].map((client) => closeOne(client)));
  clients.clear();
}

/** An administrator issues a Token with which a person connects an agent of their own. */
export async function issueToken(
  core: Core,
  administrator: Person,
  person: Person,
  input: Issue
): Promise<{ token: string; tokenId: string }> {
  const issued = ok(
    await core.call(
      'token.create',
      {
        ownerUserId: person.userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        ...input,
      },
      administrator.session
    )
  );
  return { token: issued.token, tokenId: issued.record.tokenId };
}

export type OutsideAgent = Awaited<ReturnType<typeof connectAgent>>;

/** Connects the client of the MCP SDK to `/mcp`. `legacy` is the protocol before the stateless one. */
export async function connectAgent(core: Core, token: string, mode: 'auto' | 'legacy' = 'auto') {
  const client = new Client(
    { name: 'outside-agent', version: '1.0.0' },
    { versionNegotiation: { mode } }
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${core.baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    })
  );
  clients.add(client);
  endsWhenItsCaseEnds(
    'outside agent',
    () => !closedClients.has(client),
    () => closeOne(client)
  );
  /** Calls one Tool and reads its answer. A refusal is the answer of a call that did nothing. */
  const use = async (name: string, input: Issue = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: { ...input } });
    const texts = (content as { text: string }[]).map(({ text }) => text);
    requireNothingInternal(texts.join('\n'), `/mcp ${name}`, core.dataRoot);
    return { texts, refused: isError === true, answer: parsed(texts[0]!) };
  };
  return {
    client,
    use,
    read: (operation: string, input: Issue = {}) => use('openkit_read', { operation, input }),
    call: (operation: string, input: Issue = {}, requestId?: string) =>
      use('openkit_call', { operation, input, ...(requestId ? { requestId } : {}) }),
    tools: async () => (await client.listTools()).tools.map(({ name }) => name),
  };
}

/** What Core answered to the question of this name. */
export interface Answer {
  readonly name: string;
  readonly text: string;
}

/**
 * Asks all questions again and again without a pause while `change` ends a right and `then` goes on
 * with the work, so that many requests overlap both. It sorts the answers by the change: Core had
 * answered before it began, the request was sent after Core answered the change, or neither.
 */
export async function askAround(
  questions: Readonly<Record<string, () => Promise<string>>>,
  change: () => Promise<unknown>,
  then?: () => Promise<unknown>
): Promise<{ before: Answer[]; overlapping: Answer[]; after: Answer[] }> {
  const answers = { before: [] as Answer[], overlapping: [] as Answer[], after: [] as Answer[] };
  let moment: keyof typeof answers = 'before';
  let isOver = false;
  const askOn = async (name: string, ask: () => Promise<string>) => {
    for (;;) {
      const sent = moment;
      const isLast = isOver;
      const text = await ask();
      const isBefore = sent === 'before' && moment === 'before';
      answers[sent === 'after' ? 'after' : isBefore ? 'before' : 'overlapping'].push({
        name,
        text,
      });
      if (isLast) return;
    }
  };
  const asking = Promise.all(
    Object.entries(questions).flatMap(([name, ask]) =>
      Array.from({ length: 6 }, () => askOn(name, ask))
    )
  );
  const missing = () =>
    Object.keys(questions).filter((name) => !answers.before.some((given) => given.name === name));
  const deadline = performance.now() + 30_000;
  while (missing().length > 0 && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  try {
    if (missing().length > 0) throw new Error(`No answer to ${missing().join(', ')}`);
    moment = 'overlapping';
    await change();
    moment = 'after';
    await then?.();
  } finally {
    isOver = true;
    await asking;
  }
  return answers;
}

/** The value of one text of an answer, or the text itself. */
// biome-ignore lint/suspicious/noExplicitAny: Each case asserts the fields that its promise names.
export function parsed(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
