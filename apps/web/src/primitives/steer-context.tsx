import { createContext, type ReactNode, useContext } from 'react';

export type SteerNote = { turnId: string; text: string };
/** Composer action while a Task run is open. */
export type SteerLiveMode = { turnId: string; consequence: string } & (
  | { mode: 'steer'; actionLabel: string }
  | { mode: 'keep-draft' }
);

/** Receipt joined onto one user message. */
export interface SteerReceiptView {
  requestId: string;
  state: 'sending' | 'accepted' | 'not-delivered' | 'unknown';
  reason: string | null;
  text: string | null;
  turnId: string;
}

/** What the composer and a user message need while a Task run is open. */
export interface SteerController {
  live: SteerLiveMode | null;
  pending: boolean;
  submit: (note: SteerNote) => Promise<unknown>;
  retryFor: (receipt: SteerReceiptView) => { send?: (note: SteerNote) => void; status?: ReactNode };
  look: () => void;
  receipt: (itemId: string) => SteerReceiptView | null;
}

const SteerContext = createContext<SteerController | null>(null);

/** Null outside a thread screen, including the starter and unit tests. */
export function useSteerController(): SteerController | null {
  return useContext(SteerContext);
}

export function SteerControllerProvider({
  value,
  children,
}: {
  value: SteerController;
  children: ReactNode;
}) {
  return <SteerContext.Provider value={value}>{children}</SteerContext.Provider>;
}
