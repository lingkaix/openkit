import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { type Core, ok, type Person } from './core-process.js';

/** The input of one operation or Tool. */
export type Issue = Readonly<Record<string, unknown>>;

const clients = new Set<Client>();

/** Ends every connection that this file opened. */
export async function closeAgents(): Promise<void> {
  await Promise.all([...clients].map((client) => client.close()));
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
  /** Calls one Tool and reads its answer. A refusal is the answer of a call that did nothing. */
  const use = async (name: string, input: Issue = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: { ...input } });
    const texts = (content as { text: string }[]).map(({ text }) => text);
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

/** A read of an agent, and the words by which its answer tells what a change takes away. */
export type Telling = readonly [tool: string, input: Issue, words: string];

/**
 * Asks without a pause while `change` takes something away, so that many answers are on their way
 * then, and returns the reads that Core still answered with it afterwards.
 */
export async function toldAfter(
  core: Core,
  agent: OutsideAgent,
  reads: readonly Telling[],
  change: () => Promise<unknown>
): Promise<string[]> {
  const silent = new Map<string, string>();
  const told = new Set<string>();
  const late: string[] = [];
  let isChanged = false;
  const askOn = async ([tool, input, words]: Telling) => {
    for (;;) {
      const { texts } = await agent.use(tool, input);
      const read = `${tool} ${JSON.stringify(input)}`;
      if (!texts.join().includes(words)) return void silent.set(read, texts.join());
      told.add(read);
      if (isChanged) return void late.push(read);
    }
  };
  const asking = Promise.all(
    reads.flatMap((read) => Array.from({ length: 12 }, () => askOn(read)))
  );
  const deadline = performance.now() + 30_000;
  while (told.size < reads.length && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  const before = told.size;
  await change();
  // What Core sent before the change ended is here after it answered a few times more.
  for (let trip = 0; trip < 3; trip += 1) await core.send('/api/health', { method: 'GET' });
  isChanged = true;
  await asking;
  if (before < reads.length)
    throw new Error(`Not every read told its words before the change: ${[...silent].join('\n')}`);
  return late;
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
