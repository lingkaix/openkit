/**
 * Hides the coverage directory from the program that this process runs. Only a run that counts
 * coverage loads this file, and without that directory it does nothing.
 *
 * Node copies `NODE_V8_COVERAGE` into each child process, also when the program gives the child an
 * exact environment. A reader of PDF pages with a small memory limit then fails, because it has to
 * write a report too. The threads of the process still count: Node gives a worker the environment of
 * the process itself, and not this view of it.
 */
const NAME = 'NODE_V8_COVERAGE';

if (process.env[NAME] !== undefined) {
  process.env = new Proxy(process.env, {
    get: (env, key) => (key === NAME ? undefined : Reflect.get(env, key)),
    set: (env, key, value) => Reflect.set(env, key, value),
    has: (env, key) => key !== NAME && Reflect.has(env, key),
    ownKeys: (env) => Reflect.ownKeys(env).filter((key) => key !== NAME),
    getOwnPropertyDescriptor: (env, key) =>
      key === NAME ? undefined : Reflect.getOwnPropertyDescriptor(env, key),
  });
}
