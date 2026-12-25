import { rmSync } from 'node:fs';
import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it } from 'vitest';
import type { WorkerResidentTurn } from './adapter-registry.js';
import { residentTurnFixture } from './test-support/resident-turn.js';

/** The bytes that Core sends for these words under one Item. */
function instruction(inputItemId: string, words: string) {
  const submissionId = sha256Hex(inputItemId);
  const input = `${words}\n\nOpenKit submission ${submissionId}`;
  return { inputItemId, input, submissionId, inputDigest: sha256Hex(input) };
}

const codexMessage = (role: string, text: string) => ({
  type: 'message',
  role,
  content: [{ type: 'input_text', text }],
});
const hint = { runtimeFamily: 'codex', requestKind: 'turn', nativeTurnId: 'native-turn' };
/** One inference request of the native work of each adapter that takes instructions. */
const REQUESTS = {
  codex: (
    role: string,
    texts: readonly string[],
    isMain = true
  ): readonly [string, Record<string, unknown>] => [
    '/inference/v1/responses',
    {
      openkit_runtime_hint: { ...hint, ...(isMain ? {} : { parentNativeThreadId: 'parent' }) },
      input: texts.map((text) => codexMessage(role, text)),
    },
  ],
  pi: (role: string, texts: readonly string[]): readonly [string, Record<string, unknown>] => [
    '/inference/v1/chat/completions',
    { messages: texts.map((content) => ({ role, content })) },
  ],
};

/** Runs a Turn whose native work goes on until the case ends it. */
async function runningTurn(adapterId: keyof typeof REQUESTS) {
  const fixture = residentTurnFixture(undefined, adapterId, 'Look at the tests');
  const consumed: unknown[] = [];
  let end: () => void = () => {};
  const settled = new Promise<Awaited<WorkerResidentTurn['settled']>>((resolve) => {
    end = () => resolve({ assistantText: null, status: 'completed', stopReason: 'completed' });
  });
  fixture.startTurn.mockResolvedValueOnce({
    interrupt: async () => {},
    settled,
    steer: async ({ inputItemId, inputDigest }) => ({
      disposition: 'accepted',
      inputItemId,
      inputDigest,
    }),
  });
  let started: (turn: WorkerResidentTurn) => void = () => {};
  const turn = new Promise<WorkerResidentTurn>((resolve) => {
    started = resolve;
  });
  const run = fixture.run({
    leaseId: 'lease',
    onStarted: started,
    fetch: async (url, init) => {
      const { record } = JSON.parse(init.body);
      if (url.endsWith('/events/append') && record.event.type === 'input.consumed')
        consumed.push(record.event.data);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
      };
    },
  });
  return {
    turn: await turn,
    infer: fixture.infer,
    consumed,
    finish: async () => {
      end();
      await run;
      rmSync(fixture.root, { recursive: true, force: true });
    },
  };
}

it.each(['codex', 'pi'] as const)(
  'tells Core once that %s processes an instruction, and never for one that it only took in',
  async (adapterId) => {
    // A-FLT-75, A-FLT-76
    const { turn, infer, consumed, finish } = await runningTurn(adapterId);
    const request = REQUESTS[adapterId];
    const [first, second, third] = ['it_1', 'it_2', 'it_3'].map((id) => instruction(id, 'Again'));
    const proofOf = ({ submissionId, inputDigest }: typeof first & object) => ({
      submissionId,
      inputDigest,
    });
    try {
      for (const sent of [first!, second!, third!])
        expect(await turn.steer!(sent)).toMatchObject({ disposition: 'accepted' });
      // It took them in, and its request holds only what the model or a tool said about them.
      await infer(...request('assistant', [first!.input]));
      await infer(...request('user', ['Look at the tests', 'Again']));
      expect(consumed).toEqual([]);
      // The native work reads two waiting instructions in one request.
      await infer(...request('user', ['Look at the tests', first!.input, second!.input]));
      await infer(...request('user', ['Look at the tests', first!.input, second!.input, 'Go on']));
      expect(consumed).toEqual([proofOf(first!), proofOf(second!)]);
    } finally {
      await finish();
    }
  }
);

it('does not take the request of a child agent for the processing of an instruction', async () => {
  // A-FLT-76
  const { turn, infer, consumed, finish } = await runningTurn('codex');
  const sent = instruction('it_1', 'Again');
  try {
    await turn.steer!(sent);
    await infer(...REQUESTS.codex('user', [sent.input], false));
    expect(consumed).toEqual([]);
  } finally {
    await finish();
  }
});
