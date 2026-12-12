import { Worker } from 'node:worker_threads';

// Preloaded only by the test's disposable Core processes. Retain the actual successful
// writer response, but do not replace it or touch any database bytes.
const attemptId = process.env.OPENKIT_TEST_J2_CRASH_ATTEMPT;
const mode = process.env.OPENKIT_TEST_J2_CRASH_REPLY;
if (!attemptId || !process.send || !['hold', 'observe'].includes(mode)) {
  throw new Error('The J2 crash probe requires an exact attempt and a parent IPC channel.');
}

const requests = new WeakMap();
const post = Worker.prototype.postMessage;
const emit = Worker.prototype.emit;
let captured = false;
Worker.prototype.postMessage = function (request, ...rest) {
  const mutation = request?.mutation;
  if (
    !captured &&
    request?.operation === 'nanohost-owner' &&
    mutation?.kind === 'harness-turn-lifecycle' &&
    mutation.input?.kind === 'sandbox.retire-unused-turn' &&
    mutation.input.attemptId === attemptId
  ) {
    requests.set(this, request.id);
  }
  return Reflect.apply(post, this, [request, ...rest]);
};
Worker.prototype.emit = function (event, ...args) {
  const reply = args[0];
  if (
    event === 'message' &&
    !captured &&
    typeof reply?.id === 'number' &&
    reply.id === requests.get(this)
  ) {
    captured = true;
    process.send({
      attemptId,
      mode,
      status: reply.status,
      operation: reply.operation,
      result: reply.result,
    });
    if (mode === 'hold') return true;
  }
  return Reflect.apply(emit, this, [event, ...args]);
};
