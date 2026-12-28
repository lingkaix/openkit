import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { type QueryKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Button, InlineAlert } from '../../primitives';

type Source = Awaited<ReturnType<CoreClient['operations']['runtime.file-read']>>;
type Snapshot<T> = { base: Source; value: T };
class InvalidSource extends Error {}

/** Reads describe the latest file. Only an edit, confirmed write or explicit discard changes a pinned draft. */
export function useFileDraft<T>(
  client: CoreClient,
  selectedId: string | null,
  queryKey: QueryKey,
  decode: (content: string) => T,
  encode: (content: string, value: T) => string
) {
  const cache = useQueryClient();
  const [held, setHeld] = useState<Snapshot<T> | null>(null);
  // A temporary loss of diagnostics while verifying access does not reopen the edited file.
  const id = selectedId ?? held?.base.file.id;
  const select = useCallback(
    (base: Source): Snapshot<T> => {
      if (base.file.id !== id || !base.file.revision) throw new Error('Source unavailable.');
      try {
        return { base, value: decode(base.content) };
      } catch {
        throw new InvalidSource();
      }
    },
    [decode, id]
  );
  const read = useQuery({
    queryKey,
    enabled: Boolean(id),
    queryFn: () => client.operations['runtime.file-read']({ id: id as string }),
    select,
    retry: false,
    gcTime: 0,
  });
  const [issue, setIssue] = useState<'changed' | 'unknown' | 'checked' | null>(null);
  const pending = useRef<Snapshot<T> | null>(null);
  useEffect(
    () => () => {
      pending.current = null;
    },
    []
  );
  const latest = read.isSuccess ? read.data : null;
  const current = held ?? latest;
  const changed = latest && held && latest.base.file.revision !== held.base.file.revision;
  const deleted = read.error instanceof ApiCallError && read.error.status === 404;
  if (held && !issue && (deleted || changed)) setIssue('changed');
  const save = useMutation({
    retry: false,
    mutationFn: async () => {
      const attempt = pending.current;
      if (!attempt) throw new Error('No submitted draft.');
      const { base, value } = attempt;
      const content = encode(base.content, value);
      const checked = await client.operations['runtime.validate']({
        files: [{ id: base.file.id, content }],
        mode: 'safe',
      });
      if (!checked.valid || pending.current !== attempt) return { checked, revision: null };
      try {
        const { file, diagnostics } = await client.operations['runtime.file-update']({
          id: base.file.id,
          kind: base.file.kind,
          content,
          expectedRevision: base.file.revision,
        });
        if (!file.revision) throw new Error('Missing saved revision.');
        attempt.base = { content, file: { ...base.file, revision: file.revision } };
        return {
          checked,
          revision: file.revision,
          diagnostics: diagnostics?.length ? diagnostics : checked.diagnostics,
        };
      } catch (error) {
        if (attempt === pending.current) {
          if (
            !(error instanceof ApiCallError) ||
            error.status < 400 ||
            error.status >= 500 ||
            error.status === 408
          ) {
            setIssue('unknown');
          } else if (error.status === 409 || error.status === 404) setIssue('changed');
        }
        throw error;
      }
    },
  });
  const blocked = !current || !latest || read.isFetching || save.isPending || Boolean(issue);
  function submit(onSaved: () => void) {
    if (!current || blocked || pending.current) return;
    const attempt = { ...current };
    pending.current = attempt;
    setHeld(current);
    save.mutate(undefined, {
      onSuccess: ({ revision }) => {
        if (pending.current !== attempt || !revision) return;
        // Cancel older reads, but never cover a different version already observed during the write.
        void cache.cancelQueries({ queryKey, exact: true });
        cache.setQueryData<Source>(queryKey, (observed) =>
          observed?.file.revision === current.base.file.revision ? attempt.base : undefined
        );
        setIssue(null);
        setHeld((draft) => ({ base: attempt.base, value: draft ? draft.value : attempt.value }));
        onSaved();
      },
      onSettled: () => {
        if (pending.current === attempt) pending.current = null;
      },
    });
  }
  function discard() {
    pending.current = null;
    setHeld(null);
    setIssue(null);
    save.reset();
  }
  function edit(value: T) {
    if (current) setHeld({ base: current.base, value });
    if (!pending.current) save.reset();
  }
  async function check() {
    const result = await read.refetch();
    if (issue && result.isSuccess && result.data.base.file.id === id) {
      setIssue((prior) => (prior === issue ? 'checked' : prior));
    }
  }
  function notice(preview: (value: T) => ReactNode) {
    if (!issue) return null;
    if (issue === 'unknown') {
      return (
        <>
          <InlineAlert message="Could not confirm the save. Check the file before continuing." />
          <Button isDisabled={read.isFetching} onPress={check}>
            Check file
          </Button>
        </>
      );
    }
    const available = latest && (issue === 'checked' || changed);
    return (
      <>
        <InlineAlert
          message={
            issue === 'checked' && !changed
              ? 'Compare your edits with the current file.'
              : 'The file changed. Your edits are still here.'
          }
        />
        {available ? (
          <div className="flex min-w-0 flex-col gap-2">
            <p>Latest version: {latest.base.file.revision}</p>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">
              {preview(latest.value)}
            </pre>
            <Button isDisabled={read.isFetching || save.isPending} onPress={discard}>
              Discard edits and use latest
            </Button>
          </div>
        ) : null}
      </>
    );
  }
  return {
    read,
    check,
    current,
    edit,
    submit,
    save,
    blocked,
    issue,
    notice,
    discard,
    invalid: read.error instanceof InvalidSource,
  };
}
