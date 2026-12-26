import type { ThreadDashboardResponse, TimelineRunEntry } from '@openkit/app-api-schemas';
import { QueryClientContext } from '@tanstack/react-query';
import { useContext } from 'react';
import { Link } from 'react-router-dom';
import { useOptionalCoreClient } from '../../../app/core-client';
import { useThreadDashboard } from '../data';
import { linkClass } from './BackLink';
import { fillCopy, lintCopyText, timelineCopy } from './copy';
import { hrefOf, resolve } from './resolve';

type Usage = NonNullable<TimelineRunEntry['usage']>;
type Fallback = NonNullable<TimelineRunEntry['fallback']>;
type Measurement = Usage['measurements'][number];

const CATEGORY: Record<Measurement['category'], string> = {
  llm: timelineCopy.usageLlm,
  tool: timelineCopy.usageTool,
  runtime: timelineCopy.usageRuntime,
  storage: timelineCopy.usageStorage,
  network: timelineCopy.usageNetwork,
};

const UNIT: Record<Measurement['unit'], string> = {
  tokens: timelineCopy.usageTokens,
  usd: timelineCopy.usageUsd,
  requests: timelineCopy.usageRequests,
  seconds: timelineCopy.usageSeconds,
  bytes: timelineCopy.usageBytes,
  files: timelineCopy.usageFiles,
  artifacts: timelineCopy.usageArtifacts,
  tool_calls: timelineCopy.usageToolCalls,
  capability_calls: timelineCopy.usageCapabilityCalls,
  sandbox_sessions: timelineCopy.usageSandboxSessions,
};

/** Known metric roles only. The source string itself can name a producer, never a model or route. */
function metricRole(source: string | null): string {
  if (!source) return '';
  const suffix = source.slice(source.lastIndexOf(':') + 1);
  if (suffix === 'input') return timelineCopy.usageInput;
  if (suffix === 'output') return timelineCopy.usageOutput;
  if (suffix === 'total') return timelineCopy.usageTotal;
  if (suffix === 'cache_read') return timelineCopy.usageCacheRead;
  if (suffix === 'cache_write') return timelineCopy.usageCacheWrite;
  if (suffix === 'cost_estimate') return timelineCopy.usageEstimated;
  return '';
}

/**
 * One line per recorded measurement. Input, output, cache and total stay separate.
 * A partial coverage is a lower bound. A recorded zero stays zero. Null usage adds nothing.
 */
export function environmentLines(
  usage: Usage | null | undefined,
  fallback: Fallback | null | undefined
): string[] {
  const lines: string[] = [];
  if (usage) {
    const bound = usage.coverage === 'partial' ? timelineCopy.usageAtLeast : '';
    for (const measurement of usage.measurements) {
      if (!Number.isFinite(measurement.quantity) || measurement.quantity < 0) continue;
      // A sum of small costs carries binary noise in its last digits.
      const quantity = Number(measurement.quantity.toPrecision(12));
      const category = CATEGORY[measurement.category] ?? '';
      const unit = UNIT[measurement.unit] ?? '';
      const detail = [
        unit.startsWith(category) ? '' : category,
        metricRole(measurement.source),
        unit,
      ]
        .filter((part) => part.length > 0)
        .join(' ');
      lines.push(detail.length > 0 ? `${bound}${quantity} ${detail}` : `${bound}${quantity}`);
    }
  }
  if (fallback && fallback.callsWithFallback > 0) {
    const bound = fallback.coverage === 'partial' ? timelineCopy.usageAtLeast : '';
    lines.push(
      fallback.callsWithFallback === 1
        ? fillCopy(timelineCopy.fallbackCall, { bound })
        : fillCopy(timelineCopy.fallbackCalls, { bound, count: fallback.callsWithFallback })
    );
  }
  return lines;
}

/** A plain word. "running", a banned word, or an identifier is not shown. */
function plainFact(value: string): string | null {
  const text = value.trim();
  if (!text || /\brunning\b/i.test(text) || lintCopyText(text).length > 0) return null;
  return text;
}

/** The model that this run was admitted with. The dashboard tells it for its current run only. */
export function currentRunModel(
  turnId: string,
  dashboard: ThreadDashboardResponse | undefined
): string | null {
  const environment = dashboard?.turns[0]?.id === turnId ? dashboard.environment : null;
  if (environment?.visibility !== 'available' || !environment.model) return null;
  return plainFact(environment.model.id);
}

function CurrentRunModel({
  turnId,
  workspaceId,
  threadId,
  facts,
}: {
  turnId: string;
  workspaceId: string;
  threadId: string;
  facts: 'standing' | 'wait';
}) {
  const dashboard = useThreadDashboard(workspaceId, threadId, true);
  if (!dashboard.isFetched) return null;
  // A failed current read keeps the last success in `data`. That answer is no longer admitted.
  const model = currentRunModel(turnId, dashboard.isError ? undefined : dashboard.data);
  if (facts === 'wait' && !model) return null;
  return (
    <p>
      {timelineCopy.runModel}: <span>{model ?? timelineCopy.runModelUnavailable}</span>
    </p>
  );
}

/** Opens what Core recorded when it started this run. */
export function RunStartLink(run: { workspaceId: string; threadId: string; turnId: string }) {
  const href = hrefOf(resolve({ kind: 'environment', ...run }));
  return href ? (
    <Link to={href} className={linkClass}>
      {timelineCopy.runStart}
    </Link>
  ) : null;
}

/** Recorded usage, fallback, the current run's model, and the way to the environment of the run. */
export function RunEnvironment({
  usage = null,
  fallback = null,
  turnId = null,
  workspaceId = null,
  threadId = null,
  facts = 'standing',
}: {
  usage?: Usage | null;
  fallback?: Fallback | null;
  /** Run these facts belong to. Omitted usage-only callers stay unchanged. */
  turnId?: string | null;
  workspaceId?: string | null;
  threadId?: string | null;
  /** A run that waits has no environment yet, so it shows only a model that was admitted. */
  facts?: 'standing' | 'wait';
}) {
  const client = useOptionalCoreClient();
  const queryClient = useContext(QueryClientContext);
  const lines = environmentLines(usage, fallback);
  const canRead = Boolean(client && queryClient && turnId && workspaceId && threadId);
  if (lines.length === 0 && !canRead) return null;
  const seen = new Map<string, number>();
  const rows = lines.map((line) => {
    const count = (seen.get(line) ?? 0) + 1;
    seen.set(line, count);
    return { key: `${line}:${count}`, line };
  });
  return (
    <section
      data-voice="fact"
      className="ok-voice-fact ok-meta"
      aria-label={timelineCopy.environment}
    >
      {rows.map((row) => (
        <p key={row.key}>{row.line}</p>
      ))}
      {canRead && turnId && workspaceId && threadId ? (
        <>
          <CurrentRunModel
            turnId={turnId}
            workspaceId={workspaceId}
            threadId={threadId}
            facts={facts}
          />
          {facts === 'standing' ? (
            <RunStartLink turnId={turnId} workspaceId={workspaceId} threadId={threadId} />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
