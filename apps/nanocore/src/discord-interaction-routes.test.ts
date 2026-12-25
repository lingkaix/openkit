import { generateKeyPairSync, sign } from 'node:crypto';
import { ApiErrorSchema, PROTOCOL_VERSION } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthVariables } from './auth/middleware.js';
import type { ChannelServices } from './channels/channel-services.js';
import { registerDiscordInteractionRoutes } from './channels/discord-interaction-routes.js';

const keys = generateKeyPairSync('ed25519');
const config = {
  applicationId: '123456789012345678',
  publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
};
const body = JSON.stringify({
  id: '223456789012345678',
  application_id: config.applicationId,
  type: 1,
  version: 1,
});
function headers(value = body) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    'content-type': 'application/json',
    'x-signature-timestamp': timestamp,
    'x-signature-ed25519': sign(null, Buffer.from(timestamp + value), keys.privateKey).toString(
      'hex'
    ),
  };
}
function fixture(handle = vi.fn(async () => ({ type: 1 as const }))) {
  const app = new Hono<{ Variables: AuthVariables }>();
  const recoverAttention = vi.fn<() => Promise<void>>(async () => undefined);
  const services = {
    discord: { handleVerified: handle },
    recoverAttention,
  } as unknown as ChannelServices;
  registerDiscordInteractionRoutes({
    app,
    config,
    services: () => services,
    requireOn: async () => {},
  });
  // The signed entry must complete before ordinary App authentication is considered.
  app.use('/api/*', async (c) => c.json({ error: 'ordinary-auth-required' }, 401));
  return { app, handle, recoverAttention };
}

afterEach(() => vi.useRealTimers());

describe('signed Discord HTTP entry', () => {
  it('admits a signed application ping without a Core bearer and disables caching', async () => {
    const f = fixture();
    const response = await f.app.request('/api/channels/discord/interactions', {
      method: 'POST',
      body,
      headers: headers(),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ type: 1 });
    expect(f.handle).toHaveBeenCalledOnce();
  });

  it('refuses tampered bytes and oversized input before domain dispatch', async () => {
    const f = fixture();
    const signature = headers();
    const tampered = await f.app.request('/api/channels/discord/interactions', {
      method: 'POST',
      body: `${body} `,
      headers: signature,
    });
    expect(tampered.status).toBe(401);
    const tooLarge = await f.app.request('/api/channels/discord/interactions', {
      method: 'POST',
      body: 'x'.repeat(65_537),
      headers: signature,
    });
    expect(tooLarge.status).toBe(413);
    const tooLargeText = await tooLarge.text();
    const tooLargeBody: unknown = (() => {
      try {
        return JSON.parse(tooLargeText) as unknown;
      } catch {
        return tooLargeText;
      }
    })();
    expect(ApiErrorSchema.parse(tooLargeBody)).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      code: 'payload_too_large',
      message: 'Discord input exceeds the size limit.',
    });
    expect(f.handle).not.toHaveBeenCalled();
  });

  it('keeps the admitted reply when asynchronous Attention recovery later refuses', async () => {
    const f = fixture();
    let refuse!: (error: Error) => void;
    f.recoverAttention.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          refuse = reject;
        })
    );
    const response = await f.app.request('/api/channels/discord/interactions', {
      method: 'POST',
      body,
      headers: headers(),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ type: 1 });
    expect(f.recoverAttention).toHaveBeenCalledOnce();
    refuse(new Error('simulated native attention refusal'));
    // Cross the rejection turn so the runner detects an unhandled recovery
    // promise if the signed-route owner fails to contain this separate effect.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.handle).toHaveBeenCalledOnce();
    expect(f.recoverAttention).toHaveBeenCalledOnce();
  });

  it('returns truthful progress before the inline deadline while the admitted owner remains pending', async () => {
    vi.useFakeTimers();
    let finish!: (value: { type: 1 }) => void;
    const handle = vi.fn(
      () =>
        new Promise<{ type: 1 }>((resolve) => {
          finish = resolve;
        })
    );
    const f = fixture(handle);
    const response = f.app.request('/api/channels/discord/interactions', {
      method: 'POST',
      body,
      headers: headers(),
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const received = await response;
    expect(received.status).toBe(200);
    expect(await received.json()).toMatchObject({
      type: 4,
      data: {
        content:
          'The response is still being checked. Inspect the request in OpenKit before retrying.',
        flags: 64,
      },
    });
    expect(handle).toHaveBeenCalledOnce();
    expect(f.recoverAttention).not.toHaveBeenCalled();
    finish({ type: 1 });
    await vi.runAllTimersAsync();
    expect(f.recoverAttention).toHaveBeenCalledOnce();
  });

  it('returns the protocol ApiError record for interaction failures', async () => {
    const unavailable = new Hono<{ Variables: AuthVariables }>();
    registerDiscordInteractionRoutes({
      app: unavailable,
      config,
      services: () => undefined,
      requireOn: async () => {},
    });
    const missing = await unavailable.request('/api/channels/discord/interactions', {
      method: 'POST',
      body,
      headers: headers(),
    });
    expect(missing.status).toBe(503);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    const missingBody: unknown = await missing.json();
    expect(missingBody).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      code: 'channel_unavailable',
      message: 'Discord is unavailable.',
    });
    expect(ApiErrorSchema.parse(missingBody)).toEqual(missingBody);

    const refused = fixture();
    const tampered = await refused.app.request('/api/channels/discord/interactions', {
      method: 'POST',
      body: `${body} `,
      headers: headers(),
    });
    expect(tampered.status).toBe(401);
    expect(tampered.headers.get('cache-control')).toBe('no-store');
    const tamperedBody: unknown = await tampered.json();
    expect(tamperedBody).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      code: 'invalid_discord_signature',
      message: 'Discord input was refused.',
    });
    expect(ApiErrorSchema.parse(tamperedBody)).toEqual(tamperedBody);
    expect(refused.handle).not.toHaveBeenCalled();

    const failed = fixture(
      vi.fn(async () => {
        throw new Error('raw discord failure');
      })
    );
    const processed = await failed.app.request('/api/channels/discord/interactions', {
      method: 'POST',
      body,
      headers: headers(),
    });
    expect(processed.status).toBe(503);
    expect(processed.headers.get('cache-control')).toBe('no-store');
    const processedBody: unknown = await processed.json();
    expect(processedBody).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      code: 'discord_input_failed',
      message: 'Discord input could not be processed.',
    });
    expect(ApiErrorSchema.parse(processedBody)).toEqual(processedBody);
  });
});
