import { constants, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { answerCredentialHelper } from './credential-helper-use.js';

/*
 * The answers for one request, from the material of its secret. Who may have an answer is the contract
 * `contract/a-worker-asks-for-a-credential.test.ts`. The anchors are A-VLT-9 to A-VLT-15.
 */

const SECRET = 'value-that-no-refusal-names-51d0';
const HOUR = 3_600_000;
const facts = { displayName: 'the key', grantExpiresAt: null as string | null };
const at = (offset: number) => new Date(Date.now() + offset).toISOString();
const aws = (Expiration?: string) =>
  JSON.stringify({ Version: 1, AccessKeyId: 'the-id', SecretAccessKey: SECRET, Expiration });

function refusalOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return String(error);
  }
  throw new Error('It gave an answer.');
}

describe('the end of a credential', () => {
  const ASK = { protocol: 'aws', operation: 'get' } as const;

  it('is the earlier one of the grant and of the credential itself', () => {
    const [early, late] = [at(HOUR), at(2 * HOUR)];
    for (const [ofGrant, ofCredential] of [
      [early, late],
      [late, early],
    ] as const)
      expect(
        answerCredentialHelper(ASK, aws(ofCredential), { ...facts, grantExpiresAt: ofGrant })
      ).toMatchObject({ body: { credential: { Expiration: early } }, expiresAt: early });
  });

  it('refuses what ended, and names nothing of the credential', () => {
    const refusals = [
      () => answerCredentialHelper(ASK, aws(at(-HOUR)), facts),
      () => answerCredentialHelper(ASK, aws(), { ...facts, grantExpiresAt: at(-HOUR) }),
      () => answerCredentialHelper(ASK, SECRET, facts),
    ].map(refusalOf);
    expect(new Set(refusals).size).toBe(1);
    expect(refusals[0]).not.toContain(SECRET);
  });
});

describe('a signature for the SSH agent', () => {
  const data = Buffer.from('the challenge of an SSH server');
  const pem = (key: ReturnType<typeof createPrivate>) =>
    key.export({ format: 'pem', type: 'pkcs8' }).toString();
  const createPrivate = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const rsa = createPrivate();
  const identities = { protocol: 'ssh-agent', operation: 'identities' } as const;
  const keyBlobOf = (material: string) => {
    const { body } = answerCredentialHelper(identities, material, facts);
    return 'identities' in body ? (body.identities[0]?.keyBlob ?? '') : '';
  };
  const sign = (flags: 0 | 2 | 4) => {
    const material = pem(rsa);
    const { body } = answerCredentialHelper(
      {
        ...({ protocol: 'ssh-agent', operation: 'sign', flags } as const),
        ...{ keyBlob: keyBlobOf(material), data: data.toString('base64') },
      },
      material,
      facts
    );
    return Buffer.from('signature' in body ? body.signature : '', 'base64');
  };

  it.each([
    [2, 'sha256', 'rsa-sha2-256'],
    [4, 'sha512', 'rsa-sha2-512'],
  ] as const)(
    'uses the digest that the flags %i ask for with an RSA key',
    (flags, digest, name) => {
      const signed = sign(flags);
      expect(signed.subarray(4, 4 + name.length).toString()).toBe(name);
      const key = { key: createPublicKey(rsa), padding: constants.RSA_PKCS1_PADDING };
      expect(verify(digest, data, key, signed.subarray(-256))).toBe(true);
    }
  );

  it('is refused with SHA-1, which an RSA key without flags asks for, and for another kind of key', () => {
    refusalOf(() => sign(0));
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    refusalOf(() => answerCredentialHelper(identities, pem(other), facts));
  });
});
