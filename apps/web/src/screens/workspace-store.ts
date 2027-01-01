import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { accountStorageSlot, defineAccountState } from './account/generation';

/** Browser storage key for the explicit Workspace switcher selection. */
export const WORKSPACE_SELECTION_STORAGE_KEY = accountStorageSlot('openkit-workspace');

interface WorkspaceState {
  /** The workspace the chat/task surfaces act within; null until one is chosen or defaulted. */
  currentWorkspaceId: string | null;
  /**
   * Quick Chat Workspace id of the signed-in identity that made the selection.
   * Restores must match this key so a later account does not inherit it.
   */
  selectionUserKey: string | null;
  setCurrentWorkspaceId: (id: string | null) => void;
  /** Records the signed-in identity that owns the current explicit selection. */
  bindSelectionUserKey: (key: string | null) => void;
}

/**
 * UI-only selection of the active workspace (which workspace the chat starter and
 * thread surfaces operate on). This is a presentation choice, not server truth —
 * the workspace records themselves live in TanStack Query over core-client.
 * Explicit switcher or route selection persists in local storage under
 * `openkit-workspace`, scoped to the signed-in identity. A new visit starts with a fresh store.
 */
const workspace = defineAccountState((signal) =>
  create<WorkspaceState>()(
    persist(
      (set) => ({
        currentWorkspaceId: null,
        selectionUserKey: null,
        setCurrentWorkspaceId: (id) =>
          set((state) => ({
            currentWorkspaceId: id,
            selectionUserKey: id === null ? null : state.selectionUserKey,
          })),
        bindSelectionUserKey: (key) => set({ selectionUserKey: key }),
      }),
      {
        name: WORKSPACE_SELECTION_STORAGE_KEY,
        storage: createJSONStorage(() => ({
          getItem: (key) => (signal.aborted ? null : localStorage.getItem(key)),
          setItem: (key, value) => {
            if (!signal.aborted) localStorage.setItem(key, value);
          },
          removeItem: (key) => {
            if (!signal.aborted) localStorage.removeItem(key);
          },
        })),
      }
    )
  )
);

export const useWorkspaceStore = Object.assign(
  function useWorkspaceStore<T>(selector: (state: WorkspaceState) => T) {
    const useStore = workspace();
    return useStore(selector);
  },
  {
    getState: () => workspace().getState(),
    setState: (
      value: Partial<WorkspaceState> | ((current: WorkspaceState) => Partial<WorkspaceState>)
    ) => workspace().setState(value),
    subscribe: (...args: Parameters<ReturnType<typeof workspace>['subscribe']>) =>
      workspace().subscribe(...args),
    persist: { rehydrate: () => workspace().persist.rehydrate() },
  }
);
