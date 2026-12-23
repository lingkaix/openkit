// Preloaded only by the public Worker lifecycle fixture.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread, Worker } from 'node:worker_threads';

const directory = process.env.OPENKIT_E2E_ACK_MARKERS;
if (isMainThread && directory) {
  const emit = Worker.prototype.emit;
  const restartAdmission = process.env.OPENKIT_E2E_ACK_CASE === 'restart-admit';
  const pending = new WeakMap();
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (request, ...args) {
    if (request?.kind === 'write' && typeof request.id === 'number') {
      if (
        restartAdmission &&
        request.op === 'hosts.runtime-target.mutate' &&
        request.payload?.kind === 'allocate'
      ) {
        pending.set(this, request.id);
      } else if (
        !restartAdmission &&
        request.op === 'execution.worker-control.accept-record' &&
        request.payload?.operation === 'event_append'
      ) {
        pending.set(this, request.id);
      }
    }
    return post.call(this, request, ...args);
  };
  let held = 0;
  Worker.prototype.emit = function (event, ...args) {
    const reply = args[0];
    if (event === 'message' && reply?.ok === true && pending.get(this) === reply.id) {
      pending.delete(this);
      if (restartAdmission) {
        writeFileSync(join(directory, 'held-restart-admit'), '');
        setTimeout(() => emit.call(this, event, ...args), 700);
        return true;
      }
      if (held < 2) {
        // The real worker committed. Delay only delivery of the original successful ACK to Main.
        writeFileSync(join(directory, `held-${++held}`), '');
        setTimeout(() => emit.call(this, event, ...args), 700);
        return true;
      }
    }
    return emit.call(this, event, ...args);
  };
}
