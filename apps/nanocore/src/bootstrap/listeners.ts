import { createServer as createHttpServer } from 'node:http';
import {
  createServer as createHttp2Server,
  createSecureServer as createSecureHttp2Server,
} from 'node:http2';
import { createServer as createHttpsServer } from 'node:https';
import { Server as TlsServer } from 'node:tls';
import { type ServerType, serve } from '@hono/node-server';
import { isLoopbackHost } from '../auth/loopback-host.js';
import type { CoreApp } from '../composition/core-module.js';
import type { CoreMode } from '../config/mode.js';
import { type OpenKitConfig, resolveBindHost, resolveBindPort } from '../config/openkit-config.js';
import { NANOCORE_HTTP_SERVER_OPTIONS } from '../http-server-options.js';
import { createListenerFetches } from '../nanohost-listener.js';
import {
  createNativeTlsReloadCheck,
  loadNativeTlsMaterial,
  type NativeTlsReloadCheck,
  readNativeTlsSource,
} from '../native-listener-tls.js';

/** Non-secret live binding and TLS expiry observation for one Core listener. */
export interface CoreListenerEndpointSnapshot {
  readonly bindHost: string;
  readonly port: number;
  readonly loopback: boolean;
  readonly tlsEnabled: boolean;
  readonly certificateNotAfter: string | null;
}

/** Live snapshot of Core's App and optional NanoHost listeners. */
export interface CoreListenerSnapshot {
  readonly app: CoreListenerEndpointSnapshot;
  readonly nanoHost: CoreListenerEndpointSnapshot | null;
}

/** Listener-only same-path TLS renewal outcome (S2 §4.6 / `runtime.tls-renew`). */
export interface ListenerTlsRenewalOutcome {
  readonly status: 'unchanged' | 'renewed' | 'restart_required';
  readonly certificateNotAfter: string | null;
}

/** The two listeners of Core: one for people and tools, one for NanoHosts. */
export interface CoreListeners {
  /** Finds and installs a renewed certificate. A listener without TLS has no such check. */
  readonly checkTlsChange?: NativeTlsReloadCheck | undefined;
  /** Performs listener-only same-path TLS renewal without touching SQLite configuration revisions. */
  readonly renewTls: () => Promise<ListenerTlsRenewalOutcome>;
  /** Expiry of the certificate that a secure NanoHost listener presents. */
  readonly nanoHostCertificateNotAfter: () => string | null;
  /** Current live binding and TLS certificate expiry of Core's listeners. */
  readonly snapshot: () => CoreListenerSnapshot;
  readonly open: (app: CoreApp) => Promise<void>;
  /** Stops new connections of people and tools, and resolves when the open ones have ended. */
  readonly closeApp: () => Promise<void>;
  /** The same for NanoHosts. An open connection also takes no new request then. */
  readonly closeNanoHost: () => Promise<void>;
  /** Ends the connections that are still open. */
  readonly disconnect: () => void;
}

/**
 * Resolves the separate HTTP/2 listener for NanoHosts, or null when none is configured.
 *
 * It uses plain text only when both its own address and the address that it announces to the Hosts
 * are on this machine.
 */
export function resolveNanoHostTransportListener(
  config: OpenKitConfig['nanohost'],
  appPort: number
): { readonly hostname: string; readonly port: number; readonly secure: boolean } | null {
  if (!config) return null;
  if (config.bind.port === appPort)
    throw new Error('App and NanoHost listeners must use distinct TCP ports.');
  const rendezvous = new URL(config.rendezvousUrl);
  const hostname = config.bind.host.replace(/^\[(.*)\]$/u, '$1');
  const secure = rendezvous.protocol === 'https:';
  if (!secure && (!isLoopbackHost(hostname) || !isLoopbackHost(rendezvous.hostname)))
    throw new Error('Plaintext NanoHost HTTP/2 requires loopback listener and rendezvous hosts.');
  return { hostname, port: config.bind.port, secure };
}

/**
 * Resolves both listeners from the environment and the configuration, without opening them.
 *
 * A listener that other machines can reach needs a certificate; a missing or invalid one stops the
 * start here.
 */
export async function prepareListeners(
  env: NodeJS.ProcessEnv,
  mode: CoreMode,
  config: OpenKitConfig
): Promise<CoreListeners> {
  const hostname = resolveBindHost(env, mode, config);
  const port = resolveBindPort(env, config);
  const nanoHost = resolveNanoHostTransportListener(config.nanohost, port);
  const appUsesTls = !isLoopbackHost(hostname);
  const open: { app?: ServerType; nanoHost?: ServerType } = {};
  const secureListeners = () =>
    [...(appUsesTls ? [open.app] : []), ...(nanoHost?.secure ? [open.nanoHost] : [])].map(
      (server) => {
        if (!(server instanceof TlsServer))
          throw new Error('server.tlsMaterial: the configured listener is unavailable.');
        return server;
      }
    );
  let appNotAfter: string | null = null;
  let nanoHostNotAfter: string | null = null;
  let tls: Awaited<ReturnType<typeof loadNativeTlsMaterial>>['listenOptions'] | undefined;
  let checkTlsChange: NativeTlsReloadCheck | undefined;
  if (appUsesTls || nanoHost?.secure) {
    const source = readNativeTlsSource(env);
    const material = await loadNativeTlsMaterial(source);
    tls = material.listenOptions;
    if (appUsesTls) appNotAfter = material.leafNotAfter;
    if (nanoHost?.secure) nanoHostNotAfter = material.leafNotAfter;
    checkTlsChange = createNativeTlsReloadCheck(source, material.publicGeneration, {
      listenOptions: material.listenOptions,
      listeners: secureListeners,
      installed: (expiry) => {
        if (appUsesTls) appNotAfter = expiry;
        if (nanoHost?.secure) nanoHostNotAfter = expiry;
      },
    });
  }

  return {
    checkTlsChange,
    renewTls: async () => {
      if (!checkTlsChange) {
        return {
          status: 'unchanged',
          certificateNotAfter: appNotAfter ?? nanoHostNotAfter,
        };
      }
      const change = await checkTlsChange();
      if (change === false) {
        return {
          status: 'unchanged',
          certificateNotAfter: appNotAfter ?? nanoHostNotAfter,
        };
      }
      if (change === true) {
        return {
          status: 'restart_required',
          certificateNotAfter: appNotAfter ?? nanoHostNotAfter,
        };
      }
      change();
      return {
        status: 'renewed',
        certificateNotAfter: appNotAfter ?? nanoHostNotAfter,
      };
    },
    nanoHostCertificateNotAfter: () => nanoHostNotAfter,
    snapshot: () => ({
      app: {
        bindHost: hostname,
        port,
        loopback: !appUsesTls,
        tlsEnabled: appUsesTls,
        certificateNotAfter: appNotAfter,
      },
      nanoHost: nanoHost
        ? {
            bindHost: nanoHost.hostname,
            port: nanoHost.port,
            loopback: isLoopbackHost(nanoHost.hostname),
            tlsEnabled: nanoHost.secure,
            certificateNotAfter: nanoHostNotAfter,
          }
        : null,
    }),
    open: async (app) => {
      const { appFetch, nanoHostFetch } = createListenerFetches(app.fetch);
      open.app = await listen(
        appUsesTls ? 'App server is running on https' : 'App server is running on http',
        {
          fetch: appFetch,
          hostname,
          port,
          ...(appUsesTls
            ? {
                createServer: createHttpsServer,
                serverOptions: { ...tls, ...NANOCORE_HTTP_SERVER_OPTIONS },
              }
            : { createServer: createHttpServer, serverOptions: NANOCORE_HTTP_SERVER_OPTIONS }),
        }
      );
      if (!nanoHost) return;
      // An HTTP/2 session has no idle timer, so it needs none of the HTTP/1 connection options.
      open.nanoHost = await listen(
        nanoHost.secure
          ? 'NanoHost server is running on https'
          : 'NanoHost server is running on http',
        {
          fetch: nanoHostFetch,
          hostname: nanoHost.hostname,
          port: nanoHost.port,
          ...(nanoHost.secure
            ? { createServer: createSecureHttp2Server, serverOptions: tls }
            : { createServer: createHttp2Server }),
        } as Parameters<typeof serve>[0]
      );
    },
    closeApp: () => closeServer(open.app),
    closeNanoHost: () => closeServer(open.nanoHost),
    disconnect: () => {
      for (const server of Object.values(open))
        if ('closeAllConnections' in server) server.closeAllConnections();
    },
  };
}

/** Resolves when the listener accepts connections, and rejects when its address is not available. */
function listen(label: string, options: Parameters<typeof serve>[0]): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve(options, ({ address, port }) => {
      server.off('error', reject);
      console.log(`${label}://${address}:${port}`);
      resolve(server);
    });
    server.once('error', reject);
  });
}

function closeServer(server: ServerType | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server) return resolve();
    server.close((error?: Error) => (error ? reject(error) : resolve()));
  });
}
