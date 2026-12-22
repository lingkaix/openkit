import { z } from 'zod';
import { canonicalPublicNetworkHost } from './public-network-grants.js';

/** Canonical absolute filesystem paths in Core's bounded authorization intent. */
const WorkerPolicyPathSchema = z.string().refine(
  (path) =>
    path.startsWith('/') &&
    !/[\r\n\0]/.test(path) &&
    (path === '/' ||
      path
        .slice(1)
        .split('/')
        .every((part) => part !== '' && part !== '.' && part !== '..')),
  'Worker policy path must be canonical and absolute.'
);

/** Exact Core-owned filesystem authorization, without native policy defaults. */
const WorkerFilesystemGrantSchema = z
  .object({
    access: z.enum(['read-only', 'read-write']),
    path: WorkerPolicyPathSchema,
  })
  .strict();

/** Exact Core-owned endpoint authorization; NanoHost selects the native enforcement representation. */
export const WorkerNetworkEndpointSchema = z
  .object({
    access: z.enum(['read-only', 'read-write']).optional(),
    allowEncodedSlash: z.boolean().optional(),
    binaries: z
      .array(z.string().refine((path) => path.startsWith('/') && !/[\r\n\0]/.test(path)))
      .min(1),
    host: z.string().refine((host) => host.trim().length > 0 && !/[\r\n\0]/.test(host)),
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    port: z.number().int().min(1).max(65535),
    protocol: z.literal('rest').optional(),
    rules: z
      .array(
        z
          .object({
            method: z.enum(['GET', 'POST']),
            path: z.string().refine((path) => path.startsWith('/') && !/[\r\n\0]/.test(path)),
          })
          .strict()
      )
      .optional(),
  })
  .strict()
  .refine((endpoint) => !endpoint.access || !endpoint.rules?.length)
  .refine(
    (endpoint) =>
      endpoint.allowEncodedSlash === undefined ||
      ((endpoint.protocol ?? 'rest') === 'rest' &&
        (endpoint.access ?? 'read-only') === 'read-only' &&
        endpoint.rules === undefined)
  );

/** Authority-bearing sandbox policy intent; every object boundary refuses unknown fields. */
export const WorkerSandboxPolicyIntentSchema = z
  .object({
    additionalFilesystemGrants: z.array(WorkerFilesystemGrantSchema),
    additionalNetworkEndpoints: z
      .array(WorkerNetworkEndpointSchema)
      .superRefine((endpoints, ctx) => {
        const settings = new Map<string, boolean>();
        for (const [index, endpoint] of endpoints.entries()) {
          let host: string;
          try {
            host = canonicalPublicNetworkHost(endpoint.host);
          } catch {
            ctx.addIssue({
              code: 'custom',
              message: 'Worker policy host must be exact.',
              path: [index, 'host'],
            });
            continue;
          }
          const destination = `${host}:${endpoint.port}`;
          const allowed = endpoint.allowEncodedSlash ?? false;
          if (settings.has(destination) && settings.get(destination) !== allowed)
            ctx.addIssue({
              code: 'custom',
              message: 'Composed network grants disagree on encoded-slash authority.',
              path: [index, 'allowEncodedSlash'],
            });
          settings.set(destination, allowed);
        }
      }),
  })
  .strict();

/** Filesystem grant derived from the accepted AEP. */
export type WorkerFilesystemGrant = z.infer<typeof WorkerFilesystemGrantSchema>;
/** Endpoint grant derived from the accepted AEP. */
export type WorkerNetworkEndpoint = z.infer<typeof WorkerNetworkEndpointSchema>;

/** Signals that existing scheduler admission must remain queued for physical runtime capacity. */
export class WorkerGovernanceCapacityUnavailableError extends Error {
  /** Preserves the product-safe capacity or readiness reason while retaining scheduler queue semantics. */
  public constructor(
    message = 'Worker runtime capacity is saturated.',
    readonly scope: 'backend' | 'placement' = 'backend',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkerGovernanceCapacityUnavailableError';
  }
}
