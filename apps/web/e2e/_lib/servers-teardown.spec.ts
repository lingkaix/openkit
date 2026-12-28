import { EventEmitter } from 'node:events';
import { expect, test } from '@playwright/test';
import {
  type StopProcessOps,
  type StoppableChildProcess,
  stopProcess,
  teardownAfterFailure,
  teardownIsolatedWebStack,
} from './servers.js';

interface InertChildOptions {
  readonly exitOn?: NodeJS.Signals | 'never';
  readonly exitAfterTicks?: number;
}

class InertChild extends EventEmitter implements StoppableChildProcess {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly receivedSignals: (NodeJS.Signals | number | undefined)[] = [];
  private readonly exitOn: NodeJS.Signals | 'never';
  private readonly exitAfterTicks: number;

  constructor(options: InertChildOptions = {}) {
    super();
    this.exitOn = options.exitOn ?? 'SIGTERM';
    this.exitAfterTicks = options.exitAfterTicks ?? 0;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.receivedSignals.push(signal);
    if (this.exitOn !== 'never' && signal === this.exitOn) {
      const complete = () => {
        this.signalCode = this.exitOn as NodeJS.Signals;
        this.emit('exit', null, this.signalCode);
      };
      if (this.exitAfterTicks <= 0) {
        queueMicrotask(complete);
      } else {
        let remaining = this.exitAfterTicks;
        const step = () => {
          remaining -= 1;
          if (remaining <= 0) complete();
          else setImmediate(step);
        };
        setImmediate(step);
      }
    }
    return true;
  }
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function makeClock(): {
  ops: Pick<StopProcessOps, 'now' | 'sleep'>;
  advance: (ms: number) => void;
} {
  let current = 10_000;
  return {
    ops: {
      now: () => current,
      sleep: async (ms: number) => {
        current += ms;
        await Promise.resolve();
      },
    },
    advance: (ms: number) => {
      current += ms;
    },
  };
}

test.describe('isolated Web stack teardown safety (inert spies)', () => {
  test('stopProcess: refuses EPERM on detached group probe after SIGTERM as UNKNOWN', async () => {
    const clock = makeClock();
    const calls: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const child = new InertChild({ exitOn: 'never' });

    await expect(
      stopProcess(child, 4242, {
        ...clock.ops,
        kill: (pid, signal) => {
          calls.push({ pid, signal });
          if (signal === 0) {
            throw makeErrno('EPERM', 'Operation not permitted');
          }
        },
      })
    ).rejects.toThrow(/UNKNOWN/i);

    expect(calls).toEqual([
      { pid: -4242, signal: 'SIGTERM' },
      { pid: -4242, signal: 0 },
    ]);
  });

  test('stopProcess: refuses EPERM on detached group probe during SIGKILL phase as UNKNOWN', async () => {
    const clock = makeClock();
    const calls: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    let phase: NodeJS.Signals | undefined;
    const child = new InertChild({ exitOn: 'never' });

    await expect(
      stopProcess(child, 4243, {
        ...clock.ops,
        kill: (pid, signal) => {
          calls.push({ pid, signal });
          if (signal === 'SIGTERM' || signal === 'SIGKILL') {
            phase = signal;
            return;
          }
          if (phase === 'SIGTERM') {
            clock.advance(2_001);
            return;
          }
          throw makeErrno('EPERM', 'Operation not permitted');
        },
      })
    ).rejects.toThrow(/UNKNOWN/i);

    expect(calls).toEqual([
      { pid: -4243, signal: 'SIGTERM' },
      { pid: -4243, signal: 0 },
      { pid: -4243, signal: 'SIGKILL' },
      { pid: -4243, signal: 0 },
    ]);
  });

  test('stopProcess: rejects unconfirmed non-group child after SIGKILL deadline', async () => {
    const clock = makeClock();
    const core = new InertChild({ exitOn: 'never' });

    await expect(stopProcess(core, undefined, clock.ops)).rejects.toThrow(/UNKNOWN/i);

    expect(core.receivedSignals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(core.exitCode).toBeNull();
    expect(core.signalCode).toBeNull();
  });

  test('pre-handoff: uncertain Core retains data root and pre-handoff Host port while closing workerProvider', async () => {
    const clock = makeClock();
    const core = new InertChild({ exitOn: 'never' });
    let workerProviderClosed = 0;
    let rootsRemoved = 0;
    let hostPortsReleased = 0;

    await expect(
      teardownIsolatedWebStack({
        processStops: [() => stopProcess(core, undefined, clock.ops)],
        alwaysCloseHandles: [
          async () => {
            workerProviderClosed += 1;
          },
        ],
        removeRoots: [
          async () => {
            rootsRemoved += 1;
          },
        ],
        releasePreHandoffHostPorts: () => {
          hostPortsReleased += 1;
        },
      })
    ).rejects.toThrow(/UNKNOWN/i);

    expect(workerProviderClosed).toBe(1);
    expect(rootsRemoved).toBe(0);
    expect(hostPortsReleased).toBe(0);
  });

  test('pre-handoff: startup failure plus Core/provider teardown failures preserves every failure and retains root and Host port', async () => {
    const clock = makeClock();
    const core = new InertChild({ exitOn: 'never' });
    let workerProviderClosed = 0;
    let rootsRemoved = 0;
    let hostPortsReleased = 0;
    const startupError = new Error('Pre-handoff Core waitForHttp timed out.');

    let caught: unknown;
    try {
      await teardownAfterFailure(startupError, () =>
        teardownIsolatedWebStack({
          processStops: [() => stopProcess(core, undefined, clock.ops)],
          alwaysCloseHandles: [
            async () => {
              workerProviderClosed += 1;
              throw new Error('workerProvider close failed');
            },
          ],
          removeRoots: [
            async () => {
              rootsRemoved += 1;
            },
          ],
          releasePreHandoffHostPorts: () => {
            hostPortsReleased += 1;
          },
        })
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    expect(aggregate.message).toContain('Pre-handoff Core waitForHttp timed out.');
    expect(aggregate.message).toContain('UNKNOWN');
    expect(aggregate.message).toContain('workerProvider close failed');
    expect(aggregate.errors[0]).toBe(startupError);
    expect(workerProviderClosed).toBe(1);
    expect(rootsRemoved).toBe(0);
    expect(hostPortsReleased).toBe(0);
  });

  test('pre-handoff: startup failure with confirmed Core stop and workerProvider close rejection still removes root and releases Host port while preserving both errors', async () => {
    const clock = makeClock();
    const events: string[] = [];
    const core = new InertChild({ exitOn: 'SIGTERM' });
    core.once('exit', () => events.push('core-exited'));
    const startupError = new Error('Pre-handoff bootstrap failed.');

    let caught: unknown;
    try {
      await teardownAfterFailure(startupError, () =>
        teardownIsolatedWebStack({
          processStops: [() => stopProcess(core, undefined, clock.ops)],
          alwaysCloseHandles: [
            async () => {
              events.push('workerProvider-close-failed');
              throw new Error('workerProvider close failed');
            },
          ],
          removeRoots: [
            async () => {
              events.push('root-removed');
            },
          ],
          releasePreHandoffHostPorts: () => {
            events.push('pre-handoff-host-ports-released');
          },
        })
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    expect(aggregate.message).toContain('Pre-handoff bootstrap failed.');
    expect(aggregate.message).toContain('workerProvider close failed');
    expect(aggregate.errors[0]).toBe(startupError);
    expect(events.indexOf('root-removed')).toBeGreaterThan(events.indexOf('core-exited'));
    expect(events.indexOf('pre-handoff-host-ports-released')).toBeGreaterThan(
      events.indexOf('root-removed')
    );
  });

  test('pre-handoff: confirmed Core stop closes workerProvider, removes roots, and releases pre-handoff Host port in order', async () => {
    const clock = makeClock();
    const events: string[] = [];
    const core = new InertChild({ exitOn: 'SIGTERM' });
    core.once('exit', () => events.push('core-exited'));

    await teardownIsolatedWebStack({
      processStops: [() => stopProcess(core, undefined, clock.ops)],
      alwaysCloseHandles: [
        async () => {
          events.push('workerProvider-closed');
        },
      ],
      removeRoots: [
        async () => {
          events.push('root-removed');
        },
      ],
      releasePreHandoffHostPorts: () => {
        events.push('pre-handoff-host-ports-released');
      },
    });

    expect(events[0]).toBe('core-exited');
    expect(events).toContain('workerProvider-closed');
    expect(events.indexOf('root-removed')).toBeGreaterThan(events.indexOf('core-exited'));
    expect(events.indexOf('pre-handoff-host-ports-released')).toBeGreaterThan(
      events.indexOf('root-removed')
    );
  });

  test('post-handoff: waits for unresolved Core sibling when Web group stays live, settles Worker handles without releasing Host ports, and retains roots', async () => {
    const clock = makeClock();
    const web = new InertChild({ exitOn: 'never' });
    let releaseCore!: () => void;
    const coreGate = new Promise<void>((resolve) => {
      releaseCore = resolve;
    });
    let coreStopSettled = false;
    let settledBeforeCore = false;
    let workersStopCalls = 0;
    let hostDisconnectCalls = 0;
    let workerProviderCloseCalls = 0;
    let assistantStopped = 0;
    let rootsRemoved = 0;

    const teardownPromise = teardownIsolatedWebStack({
      processStops: [
        async () => {
          await coreGate;
          coreStopSettled = true;
        },
        () =>
          stopProcess(web, 5151, {
            ...clock.ops,
            kill: (_pid, signal) => {
              if (signal === 0) clock.advance(2_001);
            },
          }),
      ],
      alwaysCloseHandles: [
        async () => {
          assistantStopped += 1;
        },
      ],
      workers: {
        stop: async () => {
          workersStopCalls += 1;
        },
        disconnect: async () => {
          hostDisconnectCalls += 1;
        },
        closeProvider: async () => {
          workerProviderCloseCalls += 1;
        },
      },
      removeRoots: [
        async () => {
          rootsRemoved += 1;
        },
      ],
    }).catch((error) => {
      settledBeforeCore = !coreStopSettled;
      throw error;
    });

    for (let tick = 0; tick < 5; tick += 1) {
      await Promise.resolve();
    }
    expect(settledBeforeCore).toBe(false);
    expect(rootsRemoved).toBe(0);
    expect(workersStopCalls).toBe(0);

    releaseCore();
    await expect(teardownPromise).rejects.toThrow(/Detached Web process group remained alive/);

    expect(coreStopSettled).toBe(true);
    expect(assistantStopped).toBe(1);
    expect(hostDisconnectCalls).toBe(1);
    expect(workerProviderCloseCalls).toBe(1);
    expect(workersStopCalls).toBe(0);
    expect(rootsRemoved).toBe(0);
  });

  test('post-handoff: uncertain Core exit after SIGKILL while Web confirms ESRCH retains roots and skips workers.stop()', async () => {
    const clock = makeClock();
    const core = new InertChild({ exitOn: 'never' });
    const web = new InertChild({ exitOn: 'never' });
    let workersStopCalls = 0;
    let hostDisconnectCalls = 0;
    let workerProviderCloseCalls = 0;
    let rootsRemoved = 0;

    await expect(
      teardownIsolatedWebStack({
        processStops: [
          () => stopProcess(core, undefined, clock.ops),
          () =>
            stopProcess(web, 5154, {
              ...clock.ops,
              kill: (_pid, signal) => {
                if (signal === 0) throw makeErrno('ESRCH', 'No such process');
              },
            }),
        ],
        workers: {
          stop: async () => {
            workersStopCalls += 1;
          },
          disconnect: async () => {
            hostDisconnectCalls += 1;
          },
          closeProvider: async () => {
            workerProviderCloseCalls += 1;
          },
        },
        removeRoots: [
          async () => {
            rootsRemoved += 1;
          },
        ],
      })
    ).rejects.toThrow(/UNKNOWN/i);

    expect(hostDisconnectCalls).toBe(1);
    expect(workerProviderCloseCalls).toBe(1);
    expect(workersStopCalls).toBe(0);
    expect(rootsRemoved).toBe(0);
  });

  test('post-handoff: Web EPERM UNKNOWN after handoff preserves startup failure and teardown UNKNOWN, settles handles without workers.stop(), and retains roots', async () => {
    const clock = makeClock();
    const core = new InertChild({ exitOn: 'SIGTERM' });
    const web = new InertChild({ exitOn: 'never' });
    let workersStopCalls = 0;
    let hostDisconnectCalls = 0;
    let workerProviderCloseCalls = 0;
    let rootsRemoved = 0;
    const startupError = new Error('Timed out waiting for http://127.0.0.1:4173/.');

    let caught: unknown;
    try {
      await teardownAfterFailure(startupError, () =>
        teardownIsolatedWebStack({
          processStops: [
            () => stopProcess(core, undefined, clock.ops),
            () =>
              stopProcess(web, 5152, {
                ...clock.ops,
                kill: (_pid, signal) => {
                  if (signal === 0) throw makeErrno('EPERM', 'Operation not permitted');
                },
              }),
          ],
          workers: {
            stop: async () => {
              workersStopCalls += 1;
            },
            disconnect: async () => {
              hostDisconnectCalls += 1;
            },
            closeProvider: async () => {
              workerProviderCloseCalls += 1;
            },
          },
          removeRoots: [
            async () => {
              rootsRemoved += 1;
            },
          ],
        })
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    expect(aggregate.message).toContain('Timed out waiting for http://127.0.0.1:4173/.');
    expect(aggregate.message).toContain('UNKNOWN');
    expect(aggregate.errors[0]).toBe(startupError);
    expect(hostDisconnectCalls).toBe(1);
    expect(workerProviderCloseCalls).toBe(1);
    expect(workersStopCalls).toBe(0);
    expect(rootsRemoved).toBe(0);
  });

  test('post-handoff: confirmed Core exit and Web ESRCH run workers.stop() and remove roots only after both stop', async () => {
    const clock = makeClock();
    const events: string[] = [];
    const core = new InertChild({ exitOn: 'SIGTERM' });
    const web = new InertChild({ exitOn: 'never' });
    core.once('exit', () => events.push('core-exited'));

    await teardownIsolatedWebStack({
      processStops: [
        () => stopProcess(core, undefined, clock.ops),
        () =>
          stopProcess(web, 5153, {
            ...clock.ops,
            kill: (_pid, signal) => {
              if (signal === 0) {
                events.push('web-esrch');
                throw makeErrno('ESRCH', 'No such process');
              }
            },
          }),
      ],
      alwaysCloseHandles: [
        async () => {
          events.push('assistant-stopped');
        },
      ],
      workers: {
        stop: async () => {
          events.push('workers-stopped');
        },
        disconnect: async () => {
          events.push('workers-disconnect-only');
        },
        closeProvider: async () => {
          events.push('workers-provider-only');
        },
      },
      removeRoots: [
        async () => {
          events.push('root-removed');
        },
      ],
    });

    const bothStoppedAt = Math.max(events.indexOf('core-exited'), events.indexOf('web-esrch'));
    expect(bothStoppedAt).toBeGreaterThanOrEqual(1);
    expect(events.indexOf('workers-stopped')).toBeGreaterThan(bothStoppedAt);
    expect(events.indexOf('root-removed')).toBeGreaterThan(bothStoppedAt);
    expect(events).not.toContain('workers-disconnect-only');
    expect(events).not.toContain('workers-provider-only');
  });
});
