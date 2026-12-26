const probe = `
import { isMainThread, Worker } from 'node:worker_threads';
if (isMainThread) {
  const send = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (request, ...rest) {
    const turn = request?.payload?.turnId;
    if (turn && request.op === 'history.goal.task.scope') {
      process.stdout.write('placement-pick ' + turn + '\\n');
    }
    if (turn && request.op === 'execution.worker-checkpoint.begin') {
      const received = (reply) => {
        if (reply.id !== request.id) return;
        this.off('message', received);
        if (reply.ok) process.stdout.write('placement-ready ' + turn + '\\n');
      };
      this.on('message', received);
    }
    return send.call(this, request, ...rest);
  };
}`;

/** Observe launch checks and completed preparation on fresh Threads without Sandbox sharing. */
export const placementProbe = {
  env: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(probe)}` },
};

/** Start after offline checks, which also read launch authority but do not assign a place. */
export function placementOrder(events: string) {
  const picks = [...events.matchAll(/placement-pick (\S+)/g)].map((match) => match[1]!);
  const ready = [...events.matchAll(/placement-ready (\S+)/g)].map((match) => match[1]!);
  return { picked: [...new Set(picks)], ready };
}
