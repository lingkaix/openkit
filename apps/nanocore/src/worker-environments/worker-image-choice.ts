import type { PairedWorkerImage } from '../diagnostics/release-identity.js';

/** Only the distribution named by this App can supply its paired image. */
export function distributionSource(reference: string, release: PairedWorkerImage): boolean {
  const [repository] = release.reference.split('@');
  return reference.startsWith(`${repository}@sha256:`) || reference.startsWith(`${repository}:`);
}

export function namedWorkerDigest(reference: string | null) {
  const pin = reference?.split('@').at(-1);
  return pin && /^sha256:[a-f0-9]{64}$/.test(pin) ? pin : null;
}

/** Compare the configured choice without treating an OCI index as a platform manifest. */
export function workerImageChoice(reference: string | null, release: PairedWorkerImage | null) {
  const distributed = reference && release && distributionSource(reference, release);
  const digest = distributed || !reference?.includes('@') ? namedWorkerDigest(reference) : null;
  if (digest && release) {
    if (release.reference.endsWith(`@${digest}`)) return { kind: 'index', key: digest } as const;
    if (release.platforms.some((p) => p.digest === digest))
      return { kind: 'platform', key: digest } as const;
  }
  return {
    kind: digest || distributed ? 'candidate' : 'custom',
    key: digest ?? reference,
  } as const;
}
