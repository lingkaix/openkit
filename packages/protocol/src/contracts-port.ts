import { canonicalJsonText } from './common/canonical-json.js';
import { readRetainedV1 } from './common/retained-format.js';

/** P01: protocol identity and the existing retained-record version gate. */
export const contractsPort = Object.freeze({
  canonicalize: canonicalJsonText,
  decodeRetainedV1: readRetainedV1,
});
