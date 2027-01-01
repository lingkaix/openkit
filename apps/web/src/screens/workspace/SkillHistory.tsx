import type { ConfigReadSet } from '@openkit/app-api-schemas';
import type { QueryClient } from '@tanstack/react-query';
import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm, readProjection } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { changeKey, currentList, held, useSentChanges } from '../../app/sent-change';
import { Button, InlineAlert } from '../../primitives';
import { workspaceKeys } from './data';

type Skill = { workspaceId: string; skillId: string };
type Version = Skill & { digest: string };
export const historyHome = (w: string) => changeKey('skill-history', w);
export const skillPath = ({ workspaceId, skillId }: Skill) => ['skill', workspaceId, skillId];
export const versionPath = (s: Version) => [...skillPath(s), 'version', s.digest];
function refreshHistory(cache: QueryClient, t: Skill) {
  return Promise.all([
    readProjection(cache, ['skill-history', t.workspaceId, t.skillId]),
    cache.invalidateQueries(
      { queryKey: workspaceKeys.catalog(t.workspaceId), exact: true },
      { throwOnError: true }
    ),
    cache.invalidateQueries(
      { queryKey: ['skill-version', t.workspaceId, t.skillId] },
      { throwOnError: true }
    ),
  ]);
}
const removeSkill = defineForm<Skill, Record<string, never>, ConfigReadSet>()({
  id: 'catalog.skill-remove',
  operation: 'catalog.skill-remove',
  labels: {},
  identity: skillPath,
  things: (t) => [skillPath(t)],
  home: (t) => historyHome(t.workspaceId),
  words: (t) => t.skillId + ' was removed from future selection',
  input: (t, _, base) => ({ ...t, expectedReadSet: base.revision }),
  refresh: refreshHistory,
  refusal: 'Core refused Skill removal. Inspect current state before another change.',
});
const purgeVersion = defineForm<Version, Record<string, never>, ConfigReadSet>()({
  id: 'catalog.skill-purge',
  operation: 'catalog.skill-purge',
  labels: {},
  identity: versionPath,
  things: (t) => [versionPath(t)],
  home: (t) => historyHome(t.workspaceId),
  words: (t) => 'the selected version of ' + t.skillId + ' was purged',
  input: (t, _, base) => ({ ...t, expectedReadSet: base.revision }),
  refresh: refreshHistory,
  install(cache, { workspaceId, skillId, digest }) {
    cache.removeQueries({ queryKey: ['skill-content', workspaceId, skillId, digest] });
    cache.removeQueries({ queryKey: ['skill-diff', workspaceId, skillId] });
  },
  refusal: 'Core refused Skill deletion. Inspect current state before another change.',
});

/** Exact retained Skill history in the selected Workspace; reads do not change selection. */
export function SkillHistory({
  workspaceId,
  skillId,
  readSet,
  blocked,
}: {
  workspaceId: string;
  skillId: string;
  readSet: ConfigReadSet;
  blocked: boolean;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const [digest, setDigest] = useState<string | null>(null);
  const history = useQuery({
    queryKey: ['skill-history', workspaceId, skillId],
    queryFn: () => client.operations['catalog.skill-version-list']({ workspaceId, skillId }),
    retry: false,
  });
  const changes = useSentChanges(client);
  const remove = changes.forms.bind(
    removeSkill,
    { workspaceId, skillId },
    { revision: readSet, values: {} },
    queryClient
  );
  const versions = history.isSuccess ? history.data.items : [];
  return (
    <div className="flex flex-col gap-2">
      {history.isPending ? (
        <p className="text-xs text-fg-muted">Loading retained versions…</p>
      ) : null}
      {history.isError ? (
        <InlineAlert
          message="Couldn't read Skill history."
          onRetry={blocked ? undefined : () => void history.refetch()}
        />
      ) : null}
      {history.isSuccess && versions.length === 0 ? <p>No retained versions.</p> : null}
      {versions.map((version) => (
        <Button
          key={version.digest}
          size="sm"
          isDisabled={blocked}
          onPress={() => setDigest(version.digest)}
        >
          Inspect {version.digest.slice(0, 19)}
        </Button>
      ))}
      {digest && history.isSuccess ? (
        <SkillVersionDetails
          key={`${workspaceId}:${skillId}:${digest}`}
          workspaceId={workspaceId}
          skillId={skillId}
          digest={digest}
          readSet={readSet}
          blocked={blocked}
          otherDigests={versions
            .map((version) => version.digest)
            .filter((other) => other !== digest)}
        />
      ) : null}
      <p className="text-xs text-fg-muted">Removal blocks future selection and retains history.</p>
      <Button
        size="sm"
        isDisabled={
          blocked || history.isError || !remove.send || remove.state?.phase === 'confirmed'
        }
        onPress={() => void remove.send?.()}
      >
        Remove Skill from future selection
      </Button>
      <ChangeStatus
        changes={changes}
        state={remove.state}
        refresh={remove.refresh}
        current={remove.state?.looked && currentList}
      />
      {remove.state?.phase === 'confirmed' ? (
        <p role="status">Skill removed from future selection.</p>
      ) : null}
    </div>
  );
}

/** Reads one exact version and binds all inspection and deletion commands to that immutable digest. */
function SkillVersionDetails({
  workspaceId,
  skillId,
  digest,
  readSet,
  blocked,
  otherDigests,
}: {
  workspaceId: string;
  skillId: string;
  digest: string;
  readSet: ConfigReadSet;
  blocked: boolean;
  otherDigests: readonly string[];
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const [path, setPath] = useState<string | null>(null);
  const [comparison, setComparison] = useState<string | null>(null);
  const [reviewed, setReviewed] = useState<string | null>(null);
  const version = useQuery({
    queryKey: ['skill-version', workspaceId, skillId, digest],
    queryFn: () =>
      client.operations['catalog.skill-version-read']({ workspaceId, skillId, digest }),
    retry: false,
  });
  const content = useQuery({
    queryKey: ['skill-content', workspaceId, skillId, digest, path],
    queryFn: () =>
      client.operations['catalog.skill-content-read']({
        workspaceId,
        skillId,
        digest,
        path: path as string,
      }),
    enabled: path !== null,
    retry: false,
  });
  const diff = useQuery({
    queryKey: ['skill-diff', workspaceId, skillId, digest, comparison],
    queryFn: () =>
      client.operations['catalog.skill-diff']({
        workspaceId,
        skillId,
        baseDigest: digest,
        candidateDigest: comparison as string,
      }),
    enabled: comparison !== null,
    retry: false,
  });
  const check = useMutation({
    mutationFn: () =>
      client.operations['catalog.skill-update-check']({ workspaceId, skillId, digest }),
    retry: false,
  });
  const changes = useSentChanges(client);
  const purge = changes.forms.bind(
    purgeVersion,
    { workspaceId, skillId, digest },
    { revision: readSet, values: {} },
    queryClient
  );
  const purged = purge.state?.phase === 'confirmed';
  const retained = version.isSuccess ? version.data.version : undefined;
  // The component is keyed by Workspace, Skill and digest. A different catalog
  // basis or loss of the retained bytes ends the review, even if it changes back.
  const basis = hashKey([readSet]);
  const changed =
    reviewed !== null && (reviewed !== basis || retained?.contentState !== 'retained');
  if (changed && reviewed !== 'changed') setReviewed('changed');
  const unavailable =
    version.isFetching || retained?.contentState !== 'retained' || purged || held(purge.state);
  return (
    <div className="flex flex-col gap-2 rounded-ok border border-border p-3">
      <p className="text-xs break-all">Retained version {digest}</p>
      {version.isPending ? <p>Loading version…</p> : null}
      {version.isError ? (
        <InlineAlert
          message="Couldn't read that Skill version."
          onRetry={blocked ? undefined : () => void version.refetch()}
        />
      ) : null}
      {retained ? (
        <>
          <p>{retained.provenance.sourceLocator ?? 'Uploaded Skill'}</p>
          <p className="text-xs break-all">
            Commit: {retained.provenance.sourceCommit ?? 'Not applicable'} · Path:{' '}
            {retained.provenance.sourceSubpath ?? '.'}
          </p>
          <p className="text-xs">Content: {purged ? 'purged' : retained.contentState}</p>
          {retained.inventory.map((file) => (
            <div key={file.path} className="flex flex-wrap gap-2">
              <span className="text-xs">
                {file.path} ·{' '}
                {file.kind === 'directory'
                  ? 'Directory'
                  : `${file.size} bytes${file.executable ? ' · executable' : ''}`}
              </span>
              {file.kind === 'file' ? (
                <Button
                  size="sm"
                  isDisabled={blocked || unavailable || content.isFetching}
                  onPress={() => setPath(file.path)}
                >
                  Read {file.path}
                </Button>
              ) : null}
            </div>
          ))}
          {content.isFetching ? <p>Loading file…</p> : null}
          {content.isError ? (
            <InlineAlert
              message="Couldn't read that Skill file."
              onRetry={blocked ? undefined : () => void content.refetch()}
            />
          ) : null}
          {content.isSuccess && !unavailable ? (
            <div>
              <p className="text-xs">File preview: {content.data.path}</p>
              <pre className="whitespace-pre-wrap break-all text-xs">
                {preview(content.data.contentBase64)}
              </pre>
              <a
                className="text-accent-content underline"
                download={content.data.path.split('/').at(-1)}
                href={`data:application/octet-stream;base64,${content.data.contentBase64}`}
              >
                Download exact file bytes
              </a>
            </div>
          ) : null}
          <Button
            size="sm"
            isDisabled={blocked || check.isPending || unavailable}
            onPress={() => check.mutate()}
          >
            Check source for updates
          </Button>
          {!unavailable && check.data ? (
            <p role="status">Source check: {check.data.status}</p>
          ) : null}
          {check.isError ? (
            <InlineAlert message="Couldn't check that Skill source. Retry the source check." />
          ) : null}
          {otherDigests.map((other) => (
            <Button
              key={other}
              size="sm"
              isDisabled={blocked || unavailable || diff.isFetching}
              onPress={() => setComparison(other)}
            >
              Compare with {other.slice(0, 19)}
            </Button>
          ))}
          {diff.isFetching ? <p>Comparing versions…</p> : null}
          {diff.isError ? (
            <InlineAlert
              message="Couldn't compare those versions."
              onRetry={blocked ? undefined : () => void diff.refetch()}
            />
          ) : null}
          {!unavailable && diff.isSuccess && diff.data.changes.length === 0 ? (
            <p>No file differences.</p>
          ) : null}
          {!unavailable && diff.isSuccess
            ? diff.data.changes.map((change) => (
                <div key={change.path} className="text-xs break-all">
                  <p>
                    {change.before === null
                      ? 'Added'
                      : change.after === null
                        ? 'Removed'
                        : 'Changed'}
                    : {change.path}
                  </p>
                  {change.before ? (
                    <p>
                      Before:{' '}
                      {change.before.kind === 'directory'
                        ? 'Directory'
                        : `${change.before.size} bytes · ${change.before.sha256}`}
                    </p>
                  ) : null}
                  {change.after ? (
                    <p>
                      After:{' '}
                      {change.after.kind === 'directory'
                        ? 'Directory'
                        : `${change.after.size} bytes · ${change.after.sha256}`}
                    </p>
                  ) : null}
                </div>
              ))
            : null}
          <p className="text-xs text-fg-muted">
            Permanent deletion removes this version's bytes. Core refuses deletion while retained
            work or catalog references still need them.
          </p>
          <Button
            size="sm"
            isDisabled={blocked || unavailable || !purge.send}
            onPress={() => setReviewed(basis)}
          >
            Delete retained version bytes
          </Button>
          {changed ? (
            <p role="alert">
              The Skill or catalog changed. Review the version again before deleting it.
            </p>
          ) : reviewed || held(purge.state) ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs break-all">
                Permanently delete {skillId} at {digest}?
              </p>
              <Button
                size="sm"
                isDisabled={blocked || !purge.send || unavailable || !reviewed}
                onPress={() => {
                  if (!reviewed || changed) return;
                  setReviewed(null);
                  void purge.send?.();
                }}
              >
                Confirm permanent deletion
              </Button>
              <Button size="sm" isDisabled={!reviewed} onPress={() => setReviewed(null)}>
                Cancel deletion
              </Button>
            </div>
          ) : null}
          <ChangeStatus
            changes={changes}
            state={purge.state}
            refresh={purge.refresh}
            current={purge.state?.looked && currentList}
          />
          {purged ? <p role="status">Version bytes permanently deleted.</p> : null}
        </>
      ) : null}
    </div>
  );
}

/** Rejects invalid UTF-8 previews without changing the exact downloadable file bytes. */
function preview(contentBase64: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(atob(contentBase64), (character) => character.charCodeAt(0))
    );
  } catch {
    return 'Preview unavailable: this file is not valid UTF-8 text.';
  }
}
