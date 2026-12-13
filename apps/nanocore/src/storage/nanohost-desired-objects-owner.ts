import type {
  ControlNanoHostDesiredObjectsInput,
  ControlNanoHostDesiredObjectsResult,
} from './nanohost-desired-objects-native.js';

/** Admitted NanoHost desired-object writer bound to one NanoHost storage opening. */
export interface NanoHostDesiredObjectsOwner {
  mutate<Kind extends ControlNanoHostDesiredObjectsInput['kind']>(
    input: Extract<ControlNanoHostDesiredObjectsInput, { kind: Kind }>
  ): Promise<Extract<ControlNanoHostDesiredObjectsResult, { kind: Kind }>>;
}

/** Binds the durable desired-object owner to the shared single-writer database worker without adding methods to bridge files. */
export function bindNanoHostDesiredObjects(
  write: (mutation: {
    readonly kind: 'desired-objects';
    readonly input: ControlNanoHostDesiredObjectsInput;
  }) => Promise<{
    readonly kind: 'desired-objects';
    readonly value: ControlNanoHostDesiredObjectsResult;
  }>
): NanoHostDesiredObjectsOwner {
  return {
    async mutate(input) {
      const reply = await write({ kind: 'desired-objects', input });
      return reply.value as Extract<
        ControlNanoHostDesiredObjectsResult,
        { kind: typeof input.kind }
      >;
    },
  };
}
