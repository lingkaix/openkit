// openkit-test-platform: posix
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTION_RECEIPT_EXTENSION_KEY,
  ACTION_RECEIPT_RESULT_MAX_BYTES,
  capabilityCallFromRow,
  findActionReceiptOffMain,
  listCapabilityCallsOffMain,
  startCapabilityCallOffMain,
  stripActionReceiptResultFromRow,
  validateActionReceiptExtension,
} from '../capability/gateway-storage.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const REQUEST_ID = '019af584-1234-7abc-8123-456789abcde0';
const fixtures: StorageFixture[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()?.close();
  }
});

describe('external Action receipt reader fault isolation', () => {
  it('enforces strict write bounds while read ignores additive members and omits the 16 KiB cap', () => {
    const workspaceId = 'ws_019af584-1234-7abc-8123-456789abcdef';
    const actor = { kind: 'user' as const, id: 'usr_019af584-1234-7abc-8123-456789abcdef' };
    const targetKey = {
      origin: 'mcp' as const,
      scope: { kind: 'workspace' as const, workspaceId },
      serverId: 'linear',
      toolName: 'create_issue',
    };
    const base = {
      actorRef: actor,
      argumentsDigest: `sha256:${sha256CanonicalJson({ title: 'Ship' })}`,
      targetKey: { ...targetKey, version: `sha256:${'a'.repeat(64)}`, bindingRevision: 1 },
    };
    expect(validateActionReceiptExtension(base, 'write')).toEqual(base);
    const oversizedResult = { text: 'x'.repeat(ACTION_RECEIPT_RESULT_MAX_BYTES + 64) };
    expect(() =>
      validateActionReceiptExtension({ ...base, result: oversizedResult }, 'write')
    ).toThrow(/16384/);
    expect(() =>
      validateActionReceiptExtension({ ...base, futureMeta: 'extra' }, 'write')
    ).toThrow();

    const parsedOversized = validateActionReceiptExtension(
      { ...base, result: oversizedResult, futureMeta: 'ignored' },
      'read'
    );
    expect(parsedOversized.targetKey).toEqual(base.targetKey);
    expect(parsedOversized.result).toEqual(oversizedResult);
    expect(Object.hasOwn(parsedOversized, 'futureMeta')).toBe(false);

    expect(() =>
      validateActionReceiptExtension({ ...base, argumentsDigest: 'not-a-digest' }, 'read')
    ).toThrow();
  });

  it('excludes unverified destination evidence on full and omitted result exports', () => {
    for (const output of [
      { result: null },
      { resultOmitted: true, resultOmittedReason: 'result_too_large' },
    ]) {
      for (const destinationObservation of ['http-202-accepted', null, { status: 202 }]) {
        const receipt = {
          actorRef: { kind: 'user', id: allocateEntityId('usr') },
          argumentsDigest: `sha256:${sha256CanonicalJson({})}`,
          targetKey: {
            origin: 'connector',
            scope: { kind: 'server' },
            entryId: 'orders',
            actionId: 'submit',
            version: `sha256:${'a'.repeat(64)}`,
            bindingRevision: 1,
          },
          ...output,
        };
        const unverified = { ...receipt, destinationObservation };
        expect(() => validateActionReceiptExtension(unverified, 'write')).toThrow();
        expect(validateActionReceiptExtension(unverified, 'read')).toEqual(receipt);
        const row = stripActionReceiptResultFromRow({
          extensions_json: JSON.stringify({ [ACTION_RECEIPT_EXTENSION_KEY]: unverified }),
        });
        const exported = JSON.parse(row.extensions_json)[ACTION_RECEIPT_EXTENSION_KEY];
        expect(exported).not.toHaveProperty('destinationObservation');
        expect(exported).not.toHaveProperty('result');
        expect(exported.targetKey).toEqual(receipt.targetKey);
      }
    }
  });

  it('distinguishes complete binding proof from legacy MCP and damaged connector receipts', () => {
    const base = {
      actorRef: { kind: 'user', id: allocateEntityId('usr') },
      argumentsDigest: `sha256:${sha256CanonicalJson({})}`,
      targetKey: {
        origin: 'connector',
        scope: { kind: 'server' },
        entryId: 'orders',
        actionId: 'submit',
      },
    };
    const version = `sha256:${'a'.repeat(64)}`;
    const bindingRevision = 4;
    const pins = { version, bindingRevision };
    expect(() => validateActionReceiptExtension(base, 'read')).toThrow(/binding evidence/);
    expect(() => validateActionReceiptExtension(base, 'write')).toThrow();
    const legacy = {
      ...base,
      targetKey: {
        origin: 'mcp',
        scope: { kind: 'server' },
        serverId: 'orders',
        toolName: 'submit',
      },
    };
    expect(validateActionReceiptExtension(legacy, 'read')).toEqual(legacy);
    expect(() => validateActionReceiptExtension(legacy, 'write')).toThrow(/binding evidence/);
    // A-PRT-106: the closed target owns both pins. Neither pin is an outer extension.
    for (const receipt of [legacy, base]) {
      const complete = { ...receipt, targetKey: { ...receipt.targetKey, ...pins } };
      for (const mode of ['read', 'write'] as const) {
        expect(validateActionReceiptExtension(complete, mode)).toEqual(complete);
        for (const half of [{ version }, { bindingRevision }]) {
          const partial = { ...receipt, targetKey: { ...receipt.targetKey, ...half } };
          expect(() => validateActionReceiptExtension(partial, mode)).toThrow(/binding evidence/);
        }
        for (const outer of [{ version }, { bindingRevision }, pins]) {
          expect(() => validateActionReceiptExtension({ ...receipt, ...outer }, mode)).toThrow();
          expect(() => validateActionReceiptExtension({ ...complete, ...outer }, mode)).toThrow();
        }
      }
    }
  });

  it('keeps usage listing and Workspace export working when one stored receipt is damaged while repeat lookup refuses 409', async () => {
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([memberId]);
    fixtures.push(fixture);
    const { dataRoot, workspaceId } = fixture;
    const actor = { kind: 'user' as const, id: memberId };
    const targetKey = {
      origin: 'mcp' as const,
      scope: { kind: 'workspace' as const, workspaceId },
      serverId: 'linear',
      toolName: 'create_issue',
    };

    const owner = { scope: 'workspace' as const, dataRoot, workspaceId };
    const started = await startCapabilityCallOffMain(owner, {
      callId: allocateEntityId('cap'),
      actionReceipt: {
        actorRef: actor,
        argumentsDigest: `sha256:${sha256CanonicalJson({ title: 'First' })}`,
        targetKey: { ...targetKey, version: `sha256:${'a'.repeat(64)}`, bindingRevision: 1 },
      },
      context: {
        workspaceId,
        authorityActor: actor,
        requestId: REQUEST_ID,
        family: 'mcp',
        operation: 'action.call',
        capabilityId: 'mcp.linear',
        serviceRef: 'linear',
        redactionClass: 'metadata-only',
      },
    });

    // Corrupt only the openkit.action/receipt extension in SQLite (invalid actorRef + embedded result).
    fixture.workspace
      .prepare('UPDATE capability_calls SET extensions_json = ? WHERE call_id = ?')
      .run(
        JSON.stringify({
          [ACTION_RECEIPT_EXTENSION_KEY]: {
            actorRef: 'damaged-actor',
            result: { privateText: 'must-not-export' },
          },
        }),
        started.id
      );
    const rawRow = fixture.workspace
      .prepare('SELECT * FROM capability_calls WHERE call_id = ?')
      .get(started.id) as { readonly extensions_json: string | null };

    // Usage row projection and Workspace export stripping both succeed without leaking result.
    const projected = capabilityCallFromRow(rawRow);
    expect(projected.id).toBe(started.id);
    expect(JSON.stringify(projected)).not.toContain('must-not-export');

    const exportedRow = stripActionReceiptResultFromRow(rawRow);
    expect(exportedRow.extensions_json).not.toContain('must-not-export');

    // Usage listing still returns the call instead of failing the whole list.
    const calls = await listCapabilityCallsOffMain(owner);
    expect(calls.some((call) => call.id === started.id)).toBe(true);

    // Repeat lookup refuses with 409 recovery_required so the caller never resends.
    await expect(findActionReceiptOffMain(owner, REQUEST_ID)).rejects.toMatchObject({
      code: 'recovery_required',
      status: 409,
    });
  });
});
