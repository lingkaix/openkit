import { useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';
import { chatKeys } from '../data';
import { sandboxDrainNotice } from './now';

const THREAD_PATH = /^\/w\/([^/]+)\/t\/([^/]+)/;

/**
 * Reads the drain notice from the Thread dashboard already loaded for this page.
 * It does not start a second dashboard read or a `turn.read` poll.
 */
export function useSandboxDrainNotice(): string | null {
  const queryClient = useQueryClient();
  const { pathname } = useLocation();
  const match = THREAD_PATH.exec(pathname);
  const workspaceId = match?.[1] ?? '';
  const threadId = match?.[2] ?? '';
  const key = chatKeys.dashboard(workspaceId, threadId);

  return useSyncExternalStore(
    (onStoreChange) => queryClient.getQueryCache().subscribe(onStoreChange),
    () => {
      if (!workspaceId || !threadId) return null;
      const state = queryClient.getQueryState(key);
      if (!state || state.status === 'error') return null;
      const dashboard = queryClient.getQueryData<{
        now?: {
          turnId?: string | null;
          sandboxDrain?: { state: string } | null;
        };
      }>(key);
      return sandboxDrainNotice(dashboard?.now);
    }
  );
}
