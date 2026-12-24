import { Buffer } from 'node:buffer';
import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual } from 'node:crypto';
import type { AgentEnvironmentCredentialDeclaration } from '@openkit/config-schema';
import {
  credentialHelperComparisonValues,
  WORKER_CREDENTIAL_HELPER_BODY_MAX_BYTES,
  WORKER_CREDENTIAL_HELPER_NATIVE_MAX_BYTES,
  type WorkerCredentialHelperCommand,
  type WorkerCredentialHelperReply,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import { OperationError } from '../operation-error.js';

/*
 * What a program in a Sandbox gets when it asks for a stored credential: the credential itself, in the
 * form of its own protocol, or a signature of an SSH key that stays here. The functions only compare,
 * read and sign. `worker-secrets.ts` decides whether the Worker may have it, and records it.
 */

const CREDENTIAL_PROTOCOLS = ['git', 'docker', 'aws', 'kubernetes', 'google'] as const;

/** The digest that Node needs for each SSH signature. Ed25519 has its own. */
const SIGNATURE_DIGEST = {
  'ssh-ed25519': null,
  'rsa-sha2-256': 'sha256',
  'rsa-sha2-512': 'sha512',
} as const;

const text = z.string().min(1).max(WORKER_CREDENTIAL_HELPER_NATIVE_MAX_BYTES);
const timestamp = z.string().datetime({ offset: true });
const gitCredential = z.object({
  username: z.string().optional(),
  password: z.string().optional(),
});
const dockerCredential = z.object({ Username: text, Secret: text });
const awsCredential = z.object({
  Version: z.literal(1),
  AccessKeyId: text,
  SecretAccessKey: text,
  SessionToken: text.optional(),
  Expiration: timestamp.optional(),
});
const kubeCredential = z.object({
  apiVersion: z.string(),
  kind: z.literal('ExecCredential'),
  status: z
    .object({
      token: text.optional(),
      clientCertificateData: text.optional(),
      clientKeyData: text.optional(),
      expirationTimestamp: timestamp.optional(),
    })
    .superRefine((value, ctx) => {
      if (
        (!value.token && !value.clientCertificateData) ||
        (value.clientCertificateData !== undefined) !== (value.clientKeyData !== undefined)
      )
        ctx.addIssue({ code: 'custom', message: 'Credential fields are incomplete.' });
    }),
});
const googleCredential = z.discriminatedUnion('token_type', [
  z.object({
    version: z.literal(1),
    success: z.literal(true),
    token_type: z.enum([
      'urn:ietf:params:oauth:token-type:id_token',
      'urn:ietf:params:oauth:token-type:jwt',
    ]),
    id_token: text,
    expiration_time: z.number().int().nonnegative().optional(),
  }),
  z.object({
    version: z.literal(1),
    success: z.literal(true),
    token_type: z.literal('urn:ietf:params:oauth:token-type:saml2'),
    saml_response: text,
    expiration_time: z.number().int().nonnegative().optional(),
  }),
]);

/** Closed refusal: parser, backend and crypto diagnostics must never become helper output. */
function unavailable(): never {
  throw new OperationError('credential_helper_unavailable', 'Credential unavailable.', 409);
}

/** Decode only canonical base64 supplied by the closed private command schema. */
function binary(value: string): Buffer {
  const bytes = Buffer.from(value, 'base64');
  if (
    bytes.toString('base64') !== value ||
    bytes.length > WORKER_CREDENTIAL_HELPER_NATIVE_MAX_BYTES
  )
    unavailable();
  return bytes;
}

/** Interpret the public key selector and admitted flags without reading any private material. */
function signingInput(command: Extract<WorkerCredentialHelperCommand, { operation: 'sign' }>) {
  const key = binary(command.keyBlob);
  const data = binary(command.data);
  if (key.length < 4 || key.length + data.length + 13 > WORKER_CREDENTIAL_HELPER_NATIVE_MAX_BYTES)
    unavailable();
  const length = key.readUInt32BE(0);
  if (length > key.length - 4) unavailable();
  const type = key.subarray(4, 4 + length).toString('ascii');
  const algorithm: keyof typeof SIGNATURE_DIGEST =
    type === 'ssh-ed25519' && command.flags === 0
      ? 'ssh-ed25519'
      : type === 'ssh-rsa' && command.flags === 2
        ? 'rsa-sha2-256'
        : type === 'ssh-rsa' && command.flags === 4
          ? 'rsa-sha2-512'
          : unavailable();
  return { key, data, algorithm };
}

/** Non-secret exact request facts for the existing operation Policy insertion point. */
export function credentialHelperRequestFacts(
  command: WorkerCredentialHelperCommand
): Record<string, unknown> {
  if (command.protocol === 'ssh-agent' && command.operation === 'sign') {
    const value = signingInput(command);
    return {
      protocol: command.protocol,
      operation: command.operation,
      keyFingerprint: `sha256:${createHash('sha256').update(value.key).digest('hex')}`,
      algorithm: value.algorithm,
      dataDigest: `sha256:${createHash('sha256').update(value.data).digest('hex')}`,
      dataBytes: value.data.length,
    };
  }
  return {
    protocol: command.protocol,
    operation: command.operation,
  };
}

/** Check native selectors against the exact immutable target, never against another reference. */
export function assertCredentialHelperTarget(
  declaration: AgentEnvironmentCredentialDeclaration,
  command: WorkerCredentialHelperCommand
): void {
  if (declaration.visibility === 'external-handle' && declaration.consumer === 'ssh-agent') {
    if (command.protocol !== 'ssh-agent') unavailable();
    credentialHelperRequestFacts(command);
    return;
  }
  if (
    declaration.visibility !== 'runtime-token' ||
    declaration.consumer !== 'credential-helper' ||
    command.protocol === 'ssh-agent' ||
    declaration.helper.protocol !== command.protocol
  )
    unavailable();
  const target = declaration.helper;
  if (target.protocol === 'git' && command.protocol === 'git') {
    if (
      command.attributes.protocol !== target.scheme ||
      command.attributes.host !== target.host ||
      (target.path !== undefined && command.attributes.path !== target.path)
    )
      unavailable();
  } else if (target.protocol === 'docker' && command.protocol === 'docker') {
    if (command.target !== target.serverUrl) unavailable();
  } else if (target.protocol === 'kubernetes' && command.protocol === 'kubernetes') {
    if (command.apiVersion !== target.apiVersion) unavailable();
  } else if (target.protocol === 'google' && command.protocol === 'google') {
    if (
      command.audience !== target.audience ||
      command.subjectTokenType !== target.subjectTokenType
    )
      unavailable();
  }
}

/** Earliest known expiration only; absence stays absent and expired material is never returned. */
function expiry(
  grantExpiry: string | null,
  materialExpiry: string | undefined,
  now: string
): string | null {
  const values = [grantExpiry, materialExpiry].filter((value): value is string => value != null);
  let earliest: number | undefined;
  for (const value of values) {
    if (!timestamp.safeParse(value).success) unavailable();
    const instant = Date.parse(value);
    if (!Number.isFinite(instant) || instant <= Date.parse(now)) unavailable();
    earliest = earliest === undefined ? instant : Math.min(earliest, instant);
  }
  return earliest === undefined ? null : new Date(earliest).toISOString();
}

/** Parse and allowlist native process output before issuing a governed response. */
function processCredential(
  material: string,
  command: Exclude<WorkerCredentialHelperCommand, { protocol: 'ssh-agent' }>,
  grantExpiry: string | null,
  now: string
): { credential: Record<string, unknown>; expiresAt: string | null } {
  const raw: unknown = JSON.parse(material);
  let credential: Record<string, unknown>;
  let expiresAt = expiry(grantExpiry, undefined, now);
  switch (command.protocol) {
    case 'git': {
      const parsed = gitCredential.parse(raw);
      if (Object.values(parsed).some((value) => value !== undefined && /[\0\r\n]/.test(value)))
        unavailable();
      const output = `${Object.entries(parsed)
        .map(([key, value]) => `${key}=${value}\n`)
        .join('')}\n`;
      if (Buffer.byteLength(output) > WORKER_CREDENTIAL_HELPER_NATIVE_MAX_BYTES) unavailable();
      return { credential: parsed, expiresAt };
    }
    case 'docker':
      credential = dockerCredential.parse(raw);
      break;
    case 'aws': {
      const parsed = awsCredential.parse(raw);
      expiresAt = expiry(grantExpiry, parsed.Expiration, now);
      credential = { ...parsed, ...(expiresAt ? { Expiration: expiresAt } : {}) };
      break;
    }
    case 'kubernetes': {
      const parsed = kubeCredential.parse(raw);
      if (parsed.apiVersion !== command.apiVersion) unavailable();
      expiresAt = expiry(grantExpiry, parsed.status.expirationTimestamp, now);
      credential = {
        ...parsed,
        status: { ...parsed.status, ...(expiresAt ? { expirationTimestamp: expiresAt } : {}) },
      };
      break;
    }
    case 'google': {
      const parsed = googleCredential.parse(raw);
      if (parsed.token_type !== command.subjectTokenType) unavailable();
      const materialExpiry =
        parsed.expiration_time === undefined
          ? undefined
          : new Date(parsed.expiration_time * 1000).toISOString();
      expiresAt = expiry(grantExpiry, materialExpiry, now);
      const seconds = expiresAt === null ? undefined : Math.floor(Date.parse(expiresAt) / 1000);
      if (seconds !== undefined && seconds <= Math.floor(Date.parse(now) / 1000)) unavailable();
      credential = { ...parsed, ...(seconds === undefined ? {} : { expiration_time: seconds }) };
      break;
    }
  }
  if (
    Buffer.byteLength(`${JSON.stringify(credential)}\n`) > WORKER_CREDENTIAL_HELPER_NATIVE_MAX_BYTES
  )
    unavailable();
  return { credential, expiresAt };
}

/** Encode an SSH string; only bounded public keys or signatures reach this encoder. */
function sshString(value: Buffer | string): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** Derive the native public key from the actual Core-held private key, never a caller hint. */
function publicKeyBlob(key: ReturnType<typeof createPrivateKey>): Buffer {
  const publicKey = createPublicKey(key).export({ format: 'jwk' });
  if (key.asymmetricKeyType === 'ed25519' && publicKey.x)
    return Buffer.concat([
      sshString('ssh-ed25519'),
      sshString(Buffer.from(publicKey.x, 'base64url')),
    ]);
  if (key.asymmetricKeyType === 'rsa' && publicKey.e && publicKey.n) {
    const mpint = (value: string) => {
      const bytes = Buffer.from(value, 'base64url');
      return sshString(bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
    };
    return Buffer.concat([sshString('ssh-rsa'), mpint(publicKey.e), mpint(publicKey.n)]);
  }
  return unavailable();
}

/** The answer to one request, without the names of its record. */
export interface CredentialHelperAnswer {
  readonly body: WorkerCredentialHelperReply extends infer Reply
    ? Reply extends unknown
      ? Omit<Reply, 'receiptId' | 'materialGeneration'>
      : never
    : never;
  /** The earlier end of the grant and of the credential itself, when one is known. */
  readonly expiresAt: string | null;
}

/**
 * Makes the answer to one request from the material of its secret. The material and the key live only
 * in this call. An SSH request gets the public key or a signature, never the private key.
 *
 * @throws OperationError with one text for every reason, because the reason can contain the secret.
 */
export function answerCredentialHelper(
  command: WorkerCredentialHelperCommand,
  material: string,
  { displayName, grantExpiresAt }: { displayName: string; grantExpiresAt: string | null }
): CredentialHelperAnswer {
  try {
    if (command.protocol !== 'ssh-agent') {
      if (Buffer.byteLength(material) > WORKER_CREDENTIAL_HELPER_BODY_MAX_BYTES) unavailable();
      const now = new Date().toISOString();
      const { credential, expiresAt } = processCredential(material, command, grantExpiresAt, now);
      return { body: { credential }, expiresAt };
    }
    if (Buffer.byteLength(material) > WORKER_CREDENTIAL_HELPER_NATIVE_MAX_BYTES) unavailable();
    const expiresAt = expiry(grantExpiresAt, undefined, new Date().toISOString());
    const key = createPrivateKey(material);
    const publicBlob = publicKeyBlob(key);
    if (command.operation === 'identities') {
      const identity = { keyBlob: publicBlob.toString('base64'), comment: displayName };
      return { body: { identities: [identity] }, expiresAt };
    }
    const request = signingInput(command);
    if (publicBlob.length !== request.key.length || !timingSafeEqual(publicBlob, request.key))
      unavailable();
    const signature = sign(SIGNATURE_DIGEST[request.algorithm], request.data, key);
    const signed = Buffer.concat([sshString(request.algorithm), sshString(signature)]);
    return { body: { signature: signed.toString('base64') }, expiresAt };
  } catch {
    return unavailable();
  }
}

/** Every secret that a credential program can have got from this material, for whichever protocol. */
export function secretsForCredentialHelpers(material: string): readonly string[] {
  let credential: unknown;
  try {
    credential = JSON.parse(material);
  } catch {
    // The Worker got no answer from a text that is not JSON.
    return [];
  }
  const parsed = z.record(z.string(), z.unknown()).safeParse(credential);
  if (!parsed.success) return [];
  return CREDENTIAL_PROTOCOLS.flatMap((protocol) => {
    try {
      return credentialHelperComparisonValues({ protocol }, { credential: parsed.data });
    } catch {
      return [];
    }
  });
}
