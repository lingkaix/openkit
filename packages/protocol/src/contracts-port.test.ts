import { describe, expect, it, vi } from 'vitest';
import { contractsPort } from './index.js';

describe('P01 protocol identity and retained format', () => {
  it('canonicalizes input using the protocol encoder', () => {
    expect(contractsPort.canonicalize({ z: 'last', a: 'first' })).toBe('{"a":"first","z":"last"}');
  });

  it('rejects an unsupported revision before it calls the family decoder', () => {
    const decode = vi.fn();
    expect(() => contractsPort.decodeRetainedV1({ schemaVersion: 2 }, decode)).toThrow(
      'Unsupported retained record format.'
    );
    expect(decode).not.toHaveBeenCalled();
  });

  it('preserves the family decoder’s error for a supported revision', () => {
    const error = new TypeError('Invalid test payload.');
    const decode = () => {
      throw error;
    };
    expect(() => contractsPort.decodeRetainedV1({ schemaVersion: 1 }, decode)).toThrow(error);
  });
});
