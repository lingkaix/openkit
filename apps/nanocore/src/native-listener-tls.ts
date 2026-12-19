import { createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createSecureContext } from 'node:tls';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

/** The launch-selected files used by both native listener types. */
export interface NativeTlsSource {
  readonly certPath: string;
  readonly keyPath: string;
}

/** Native listener options after the certificate and key have passed startup validation. */
export interface NativeTlsListenOptions {
  readonly cert: Buffer;
  readonly key: Buffer;
}

/** Existing-plan path for same-path TLS material. */
export const LISTENER_TLS_PLAN_PATH = 'server.tlsMaterial';
/** Diagnostics for unreadable material and invalid pairs exclude source paths and bytes. */
export const INVALID_NATIVE_TLS_PAIR = `${LISTENER_TLS_PLAN_PATH}: the configured TLS pair is unreadable or invalid.`;

/** Captures the launch selectors once when a listener requires TLS. */
export function readNativeTlsSource(env: {
  readonly OPENKIT_TLS_CERT_FILE?: string;
  readonly OPENKIT_TLS_KEY_FILE?: string;
}): NativeTlsSource {
  const certPath = env.OPENKIT_TLS_CERT_FILE?.trim();
  const keyPath = env.OPENKIT_TLS_KEY_FILE?.trim();
  if (!certPath || !keyPath) {
    throw new Error('A TLS listener requires OPENKIT_TLS_CERT_FILE and OPENKIT_TLS_KEY_FILE.');
  }
  return { certPath, keyPath };
}

/** Loads the same trusted paths and checks the same pair for boot and for a reload probe. */
export async function loadNativeTlsMaterial(source: NativeTlsSource): Promise<{
  leafNotAfter: string;
  listenOptions: NativeTlsListenOptions;
  publicGeneration: string;
}> {
  try {
    const [cert, key] = await Promise.all([readFile(source.certPath), readFile(source.keyPath)]);
    createSecureContext({ cert, key });
    const certificates = cert
      .toString('ascii')
      .match(/-----BEGIN ((?:TRUSTED |X509 )?CERTIFICATE)-----[^-]*-----END \1-----/g);
    if (!certificates?.length) throw new Error(INVALID_NATIVE_TLS_PAIR);
    const leafNotAfter = new X509Certificate(certificates[0]).validToDate;
    if (!Number.isFinite(leafNotAfter.getTime())) throw new Error(INVALID_NATIVE_TLS_PAIR);
    const digest = createHash('sha256');
    for (const certificate of certificates) digest.update(new X509Certificate(certificate).raw);
    return {
      leafNotAfter: leafNotAfter.toISOString(),
      listenOptions: { cert, key },
      publicGeneration: digest.digest('hex'),
    };
  } catch {
    throw new Error(INVALID_NATIVE_TLS_PAIR);
  }
}

/** A probe without installation authority reports only whether a restart is needed. */
export type NativeTlsReloadCheck = () => Promise<boolean | (() => void)>;

interface ServingTls {
  listenOptions: NativeTlsListenOptions;
  listeners(): readonly Pick<import('node:tls').Server, 'setSecureContext'>[];
  installed(leafNotAfter: string): void;
}

type Material = Awaited<ReturnType<typeof loadNativeTlsMaterial>>;

/** Check off Main and pin the exact validated bytes until synchronous snapshot installation. */
export function createNativeTlsReloadCheck(
  source: NativeTlsSource,
  servingGeneration: string,
  serving?: ServingTls
): NativeTlsReloadCheck {
  let pending: Promise<Material> | undefined;
  return async () => {
    pending ??= new Promise<Material>((resolve, reject) => {
      const fail = () => reject(new Error(INVALID_NATIVE_TLS_PAIR));
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { nativeListenerTlsSource: source },
      });
      worker.once('message', (pair: Material | null) => {
        if (pair) resolve(pair);
        else fail();
      });
      worker.once('error', fail);
      worker.once('exit', fail);
    }).finally(() => {
      pending = undefined;
    });
    const pair = await pending;
    if (pair.publicGeneration === servingGeneration) return false;
    if (!serving) return true;
    // Worker structured cloning turns Buffers into Uint8Arrays.
    const options = {
      cert: Buffer.from(pair.listenOptions.cert),
      key: Buffer.from(pair.listenOptions.key),
    };
    return () => {
      const listeners = serving.listeners();
      if (!listeners.length) throw new Error(INVALID_NATIVE_TLS_PAIR);
      // No event-loop turn between switches, or between a failed switch and restoration.
      let switched = 0;
      try {
        for (const listener of listeners) {
          listener.setSecureContext(options);
          switched++;
        }
      } catch (cause) {
        try {
          for (const listener of listeners.slice(0, switched))
            listener.setSecureContext(serving.listenOptions);
        } catch (restoreError) {
          throw new Error(
            `${LISTENER_TLS_PLAN_PATH}: secure context restoration unconfirmed; inspect both listeners.`,
            { cause: restoreError }
          );
        }
        throw new Error(`${LISTENER_TLS_PLAN_PATH}: secure context installation failed.`, {
          cause,
        });
      }
      serving.listenOptions = options;
      servingGeneration = pair.publicGeneration;
      serving.installed(pair.leafNotAfter);
    };
  };
}

// Shared imports must initialize synchronously. The pair never enters a plan or snapshot.
if (!isMainThread && parentPort && workerData?.nativeListenerTlsSource) {
  const port = parentPort;
  void loadNativeTlsMaterial(workerData.nativeListenerTlsSource as NativeTlsSource).then(
    (pair) => port.postMessage(pair),
    () => port.postMessage(null)
  );
}
