import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

function contentDigest(hash: Uint8Array) {
  return `sha256:${bytesToHex(hash)}`;
}

/** Hash the exact UTF-8 bytes, including where the browser does not expose Web Crypto. */
export async function sha256DigestOfUtf8(text: string) {
  const bytes = new TextEncoder().encode(text);
  const subtle = globalThis.crypto?.subtle;
  const hash = subtle ? new Uint8Array(await subtle.digest('SHA-256', bytes)) : sha256(bytes);
  return { digest: contentDigest(hash), byteLength: bytes.byteLength };
}

/** Web Crypto requires a complete buffer. Keep file reads incremental and bounded. */
export function createContentDigest() {
  const hash = sha256.create();
  return {
    update(bytes: Uint8Array) {
      hash.update(bytes);
    },
    digest: () => contentDigest(hash.digest()),
    destroy: () => hash.destroy(),
  };
}
