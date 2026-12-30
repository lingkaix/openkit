import { z } from 'zod';

/** Exact network destinations allowed for a Worker image build. */
export const AgentEnvironmentBuildEgressSchema = z
  .array(
    z
      .object({
        host: z.union([z.hostname(), z.ipv4(), z.ipv6()]),
        port: z.number().int().min(1).max(65_535),
      })
      .strict()
  )
  .min(1);
