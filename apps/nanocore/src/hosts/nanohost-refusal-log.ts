/** Tells an operator why Core refuses a Host. */
export interface NanoHostRefusalLog {
  /** Writes one line for a reason that is new since the last admission. */
  refused(reason: string): void;
  /** A Host has the place, so the next refusal is news again. */
  admitted(): void;
}

/** A refused Host calls again and again, so each reason is logged once until a Host is admitted. */
export function createRefusalLog(): NanoHostRefusalLog {
  const logged = new Set<string>();
  return {
    refused(reason) {
      if (logged.has(reason)) return;
      logged.add(reason);
      console.error(`nanohost_transport_admission_refused reason=${reason}`);
    },
    admitted: () => logged.clear(),
  };
}
