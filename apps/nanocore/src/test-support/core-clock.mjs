/**
 * Lets a test move the time of one Core process ahead. Core loads this file before its own program, in
 * each of its threads, only when the case asks for it (`movableClock` of `startCore`).
 *
 * `Date`, `performance.now`, `AbortSignal.timeout` and each `setTimeout` of one second or more move
 * together. A timer whose time is over then runs as soon as it can, the earliest first. `setInterval` and
 * `node:timers/promises` keep the real time: Core uses them for short pauses only. Storage deadlines use `process.hrtime` and keep
 * the real time, so work that runs at that moment does not fail.
 */
import { BroadcastChannel, isMainThread } from 'node:worker_threads';

const realDate = Date.now;
const realElapsed = performance.now.bind(performance);
const wait = globalThis.setTimeout;
const LONG_MS = 1_000;
let ahead = 0;
/** The long timers that did not run yet, each with the time at which it is due. */
const waiting = new Set();

performance.now = () => realElapsed() + ahead;
globalThis.Date = new Proxy(Date, {
  construct: (target, input) =>
    input.length > 0 ? new target(...input) : new target(realDate() + ahead),
  apply: () => new Date().toString(),
  get: (target, key) => (key === 'now' ? () => realDate() + ahead : Reflect.get(target, key)),
});

/** The timer stays the one that Node made, so that `clearTimeout`, `unref` and `refresh` work on it. */
function movable(run, ms, ...input) {
  if (!(ms >= LONG_MS)) return wait(run, ms, ...input);
  const entry = { due: performance.now() + ms, early: undefined, ranEarly: false, wasHeld: false };
  const settle = () => {
    waiting.delete(entry);
    clearTimeout(entry.early);
  };
  const timer = wait(() => {
    if (entry.ranEarly) return;
    settle();
    run(...input);
  }, ms);
  const refresh = timer.refresh.bind(timer);
  timer.refresh = () => {
    settle();
    if (entry.wasHeld) timer.ref();
    entry.ranEarly = false;
    entry.due = performance.now() + ms;
    waiting.add(entry);
    return refresh();
  };
  entry.isCleared = () => timer._destroyed;
  entry.run = () => {
    settle();
    if (entry.isCleared()) return;
    // `clearTimeout` would end it for good, and a later `refresh` must start it again.
    entry.ranEarly = true;
    entry.wasHeld = timer.hasRef();
    timer.unref();
    run(...input);
  };
  waiting.add(entry);
  return timer;
}
globalThis.setTimeout = Object.defineProperties(movable, Object.getOwnPropertyDescriptors(wait));

const realSignal = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => {
  if (!(ms >= LONG_MS)) return realSignal(ms);
  const over = new AbortController();
  const reason = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  movable(() => over.abort(reason), ms).unref();
  return over.signal;
};

function pass(ms) {
  ahead += ms;
  for (const entry of [...waiting].sort((a, b) => a.due - b.due)) {
    clearTimeout(entry.early);
    if (entry.isCleared()) waiting.delete(entry);
    else entry.early = wait(entry.run, Math.max(1, entry.due - performance.now())).unref();
  }
}

const threads = new BroadcastChannel('openkit-test-clock');
threads.unref();
if (isMainThread) {
  process.on('message', ({ passTime }) => {
    threads.postMessage(passTime);
    pass(passTime);
    process.send({ passed: passTime });
  });
  process.channel.unref();
} else {
  threads.onmessage = ({ data }) => pass(data);
}
