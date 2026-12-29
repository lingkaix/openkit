import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test } from '@playwright/test';
import type { Core, Reply } from '../../../nanocore/src/test-support/core-process.js';
import type { ModelProvider } from '../../../nanocore/src/test-support/model-provider-stub.js';
import {
  type StopProcessOps,
  type StoppableChildProcess,
  setInitialServerBrowserOrigin,
  stopProcess,
  teardownAfterFailure,
  teardownIsolatedWebStack,
} from './servers.js';
import {
  configureStandInHost,
  type StandInHostHandle,
  type StandInOwner,
  startStandInWorkers,
  stopStandInWorkersHandles,
} from './stand-in-workers.js';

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

  test('post-handoff: Host disconnect rejection blocks root removal and Host port release while closing provider and preserving startup failure', async () => {
    const clock = makeClock();
    const core = new InertChild({ exitOn: 'SIGTERM' });
    const web = new InertChild({ exitOn: 'never' });
    let providerCloseCalls = 0;
    let hostPortsReleased = 0;
    let rootsRemoved = 0;
    const startupError = new Error('Web dev server launch timed out.');
    const disconnectError = new Error('Host disconnect timed out.');

    let caught: unknown;
    try {
      await teardownAfterFailure(startupError, () =>
        teardownIsolatedWebStack({
          processStops: [
            () => stopProcess(core, undefined, clock.ops),
            () =>
              stopProcess(web, 5155, {
                ...clock.ops,
                kill: (_pid, signal) => {
                  if (signal === 0) throw makeErrno('ESRCH', 'No such process');
                },
              }),
          ],
          workers: {
            stop: () =>
              stopStandInWorkersHandles({
                disconnect: async () => {
                  throw disconnectError;
                },
                closeProvider: async () => {
                  providerCloseCalls += 1;
                },
                releasePorts: () => {
                  hostPortsReleased += 1;
                },
              }),
            disconnect: async () => {
              throw disconnectError;
            },
            closeProvider: async () => {
              providerCloseCalls += 1;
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
    expect(aggregate.errors[0]).toBe(startupError);
    expect(aggregate.errors).toContain(disconnectError);
    expect(providerCloseCalls).toBe(1);
    expect(hostPortsReleased).toBe(0);
    expect(rootsRemoved).toBe(0);
  });

  test('stand-in Worker stop closes model provider and retains Host ports when Host disconnect rejects', async () => {
    let providerCloseCalls = 0;
    let hostPortsReleased = 0;
    const disconnectError = new Error('Host disconnect failed.');
    const providerError = new Error('Model provider close failed.');

    let caught: unknown;
    try {
      await stopStandInWorkersHandles({
        disconnect: async () => {
          throw disconnectError;
        },
        closeProvider: async () => {
          providerCloseCalls += 1;
          throw providerError;
        },
        releasePorts: () => {
          hostPortsReleased += 1;
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    expect(aggregate.errors).toEqual([disconnectError, providerError]);
    expect(providerCloseCalls).toBe(1);
    expect(hostPortsReleased).toBe(0);
  });

  test('stand-in Worker stop releases Host ports only after Host disconnect confirms stopped', async () => {
    const events: string[] = [];

    await stopStandInWorkersHandles({
      disconnect: async () => {
        events.push('host-disconnected');
      },
      closeProvider: async () => {
        events.push('provider-closed');
      },
      releasePorts: () => {
        events.push('host-ports-released');
      },
    });

    expect(events).toEqual(['host-disconnected', 'provider-closed', 'host-ports-released']);
  });

  test('pre-handoff: Host registered before connect is disconnected on prepareImage rejection, blocking root removal and port release if disconnect rejects', async () => {
    const clock = makeClock();
    const core = new InertChild({ exitOn: 'SIGTERM' });
    let pendingHost: Pick<StandInHostHandle, 'disconnect'> | undefined;
    let hostConnected = 0;
    let hostDisconnected = 0;
    let workerProviderClosed = 0;
    let rootsRemoved = 0;
    let hostPortsReleased = 0;
    const prepareError = new Error('Worker preparation failed.');
    const disconnectError = new Error('Pending Host disconnect failed.');

    const fakeOwner: StandInOwner = {
      email: 'owner@example.test',
      password: 'unused',
      session: { cookie: 'sid=1', authorization: 'Bearer tok' },
      token: 'tok',
      tokenId: 'tok_1',
    };
    const fakeCore = {
      baseUrl: 'http://127.0.0.1:1',
      dataRoot: '/inert',
      call: async (operation: string): Promise<Reply> => ({
        status: operation === 'nanohost.enroll' ? 201 : 200,
        body: {},
        raw: '{}',
      }),
    } as unknown as Core;
    const fakeProvider = {
      close: async () => {
        workerProviderClosed += 1;
      },
    } as unknown as ModelProvider;

    let caught: unknown;
    try {
      await startStandInWorkers(
        'http://127.0.0.1:1',
        '/inert',
        { port: 24_001, slots: '/inert/slots' },
        fakeProvider,
        'http://127.0.0.1:2',
        {
          onHost: (host) => {
            pendingHost = host;
          },
          bootstrapOwner: async () => fakeOwner,
          createCore: () => fakeCore,
          readServerConfig: async () => JSON.stringify({ nanohost: { identityId: 'stand-in' } }),
          createHost: () => ({
            connect: async () => {
              hostConnected += 1;
            },
            disconnect: async () => {
              hostDisconnected += 1;
              throw disconnectError;
            },
          }),
          prepare: async () => {
            throw prepareError;
          },
        }
      );
    } catch (error) {
      try {
        await teardownAfterFailure(error, () =>
          teardownIsolatedWebStack({
            processStops: [() => stopProcess(core, undefined, clock.ops)],
            ...(pendingHost ? { hostStops: [() => pendingHost!.disconnect()] } : {}),
            alwaysCloseHandles: [() => fakeProvider.close()],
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
      } catch (combined) {
        caught = combined;
      }
    }

    expect(hostConnected).toBe(1);
    expect(pendingHost).toBeDefined();
    expect(hostDisconnected).toBe(1);
    expect(workerProviderClosed).toBe(1);
    expect(rootsRemoved).toBe(0);
    expect(hostPortsReleased).toBe(0);
    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    expect(aggregate.errors[0]).toBe(prepareError);
    expect(aggregate.errors).toContain(disconnectError);
  });

  test('pre-handoff: confirmed disconnect of Host registered before connect allows root removal and Host port release while preserving activateImage failure', async () => {
    const clock = makeClock();
    const core = new InertChild({ exitOn: 'SIGTERM' });
    const events: string[] = [];
    core.once('exit', () => events.push('core-exited'));
    let pendingHost: Pick<StandInHostHandle, 'disconnect'> | undefined;
    const activateError = new Error('Worker activation failed.');

    const fakeOwner: StandInOwner = {
      email: 'owner@example.test',
      password: 'unused',
      session: { cookie: 'sid=1', authorization: 'Bearer tok' },
      token: 'tok',
      tokenId: 'tok_1',
    };
    const fakeCore = {
      baseUrl: 'http://127.0.0.1:1',
      dataRoot: '/inert',
      call: async (operation: string): Promise<Reply> => ({
        status: operation === 'nanohost.enroll' ? 201 : 200,
        body: {},
        raw: '{}',
      }),
    } as unknown as Core;
    const fakeProvider = {
      close: async () => {
        events.push('provider-closed');
      },
    } as unknown as ModelProvider;

    let caught: unknown;
    try {
      await startStandInWorkers(
        'http://127.0.0.1:1',
        '/inert',
        { port: 24_002, slots: '/inert/slots' },
        fakeProvider,
        'http://127.0.0.1:2',
        {
          onHost: (host) => {
            pendingHost = host;
          },
          bootstrapOwner: async () => fakeOwner,
          createCore: () => fakeCore,
          readServerConfig: async () => JSON.stringify({ nanohost: { identityId: 'stand-in' } }),
          createHost: () => ({
            connect: async () => {
              events.push('host-connected');
            },
            disconnect: async () => {
              events.push('host-disconnected');
            },
          }),
          prepare: async () => ({ state: 'resolved', result: { id: 'img_1' } }),
          activate: async () => {
            throw activateError;
          },
        }
      );
    } catch (error) {
      try {
        await teardownAfterFailure(error, () =>
          teardownIsolatedWebStack({
            processStops: [() => stopProcess(core, undefined, clock.ops)],
            ...(pendingHost ? { hostStops: [() => pendingHost!.disconnect()] } : {}),
            alwaysCloseHandles: [() => fakeProvider.close()],
            removeRoots: [
              async () => {
                events.push('root-removed');
              },
            ],
            releasePreHandoffHostPorts: () => {
              events.push('host-ports-released');
            },
          })
        );
      } catch (combined) {
        caught = combined;
      }
    }

    expect(caught).toBe(activateError);
    expect(pendingHost).toBeDefined();
    expect(events).toContain('core-exited');
    expect(events).toContain('host-disconnected');
    const ownersStoppedAt = Math.max(
      events.indexOf('core-exited'),
      events.indexOf('host-disconnected')
    );
    expect(events.indexOf('root-removed')).toBeGreaterThan(ownersStoppedAt);
    expect(events.indexOf('host-ports-released')).toBeGreaterThan(events.indexOf('root-removed'));
  });

  test('standalone startStandInWorkers disconnects Host on prepareImage failure and preserves both errors when disconnect also rejects', async () => {
    let hostDisconnected = 0;
    const prepareError = new Error('Standalone preparation failed.');
    const disconnectError = new Error('Standalone disconnect failed.');
    const fakeOwner: StandInOwner = {
      email: 'owner@example.test',
      password: 'unused',
      session: { cookie: 'sid=1', authorization: 'Bearer tok' },
      token: 'tok',
      tokenId: 'tok_1',
    };
    const fakeCore = {
      baseUrl: 'http://127.0.0.1:1',
      dataRoot: '/inert',
      call: async (operation: string): Promise<Reply> => ({
        status: operation === 'nanohost.enroll' ? 201 : 200,
        body: {},
        raw: '{}',
      }),
    } as unknown as Core;

    let caught: unknown;
    try {
      await startStandInWorkers(
        'http://127.0.0.1:1',
        '/inert',
        { port: 24_003, slots: '/inert/slots' },
        { close: async () => {} } as unknown as ModelProvider,
        'http://127.0.0.1:2',
        {
          bootstrapOwner: async () => fakeOwner,
          createCore: () => fakeCore,
          readServerConfig: async () => JSON.stringify({ nanohost: { identityId: 'stand-in' } }),
          createHost: () => ({
            connect: async () => {},
            disconnect: async () => {
              hostDisconnected += 1;
              throw disconnectError;
            },
          }),
          prepare: async () => {
            throw prepareError;
          },
        }
      );
    } catch (error) {
      caught = error;
    }

    expect(hostDisconnected).toBe(1);
    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    expect(aggregate.errors).toEqual([prepareError, disconnectError]);
  });

  test('configureStandInHost releases reserved Host port when mkdir fails and preserves cleanup error', async () => {
    let released = 0;
    let removedSlots = 0;
    const mkdirError = new Error('mkdir EACCES');
    const releaseError = new Error('releaseHostPorts failed');

    let caught: unknown;
    try {
      await configureStandInHost('/inert/data-root', {
        readConfiguredPorts: async () => new Set(),
        reservePort: async () => 25_001,
        releasePorts: () => {
          released += 1;
          throw releaseError;
        },
        mkdir: async () => {
          throw mkdirError;
        },
        rm: async () => {
          removedSlots += 1;
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(released).toBe(1);
    expect(removedSlots).toBe(0);
    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught as AggregateError;
    expect(aggregate.errors).toEqual([mkdirError, releaseError]);
  });

  test('configureStandInHost releases reserved Host port and removes created slots when writeFile fails', async () => {
    let released = 0;
    const removedPaths: string[] = [];
    const writeError = new Error('writeFile ENOSPC');

    await expect(
      configureStandInHost('/inert/data-root', {
        readConfiguredPorts: async () => new Set(),
        reservePort: async () => 25_002,
        releasePorts: () => {
          released += 1;
        },
        mkdir: async () => undefined,
        rm: async (path) => {
          removedPaths.push(path);
        },
        readFile: async (path) =>
          path.endsWith('layout.json')
            ? JSON.stringify({ deploymentId: 'dep_1' })
            : JSON.stringify({ schemaVersion: 1 }),
        writeFile: async () => {
          throw writeError;
        },
      })
    ).rejects.toBe(writeError);

    expect(released).toBe(1);
    expect(removedPaths).toHaveLength(1);
    expect(removedPaths[0]).toContain('host-credentials-');
  });

  test('configureStandInHost keeps reserved Host port and slots on success', async () => {
    let released = 0;
    let removedSlots = 0;
    let writtenPath = '';

    const place = await configureStandInHost('/inert/data-root', {
      readConfiguredPorts: async () => new Set([4000]),
      reservePort: async () => 25_003,
      releasePorts: () => {
        released += 1;
      },
      mkdir: async () => undefined,
      rm: async () => {
        removedSlots += 1;
      },
      readFile: async (path) =>
        path.endsWith('layout.json')
          ? JSON.stringify({ deploymentId: 'dep_1' })
          : JSON.stringify({ schemaVersion: 1 }),
      writeFile: async (path) => {
        writtenPath = path;
      },
    });

    expect(place.port).toBe(25_003);
    expect(place.slots).toContain('host-credentials-');
    expect(writtenPath).toBe('/inert/data-root/config/boot.jsonc');
    expect(released).toBe(0);
    expect(removedSlots).toBe(0);
  });

  test('setInitialServerBrowserOrigin bounds a stalled SIGTERM-ignoring operator and confirms process exit before returning', async () => {
    let spawnedChild: ReturnType<typeof spawn> | undefined;
    let stopConfirmed = 0;
    let uncertainStop = 0;

    await expect(
      setInitialServerBrowserOrigin('/inert/data-root', 'http://127.0.0.1:41001', {
        timeoutMs: 150,
        spawnChild: (_command, _args, options) => {
          const child = spawn(
            process.execPath,
            ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10_000);"],
            {
              cwd: options.cwd,
              env: options.env,
              detached: options.detached,
              stdio: options.stdio,
            }
          );
          spawnedChild = child;
          return child;
        },
        onStopConfirmed: () => {
          stopConfirmed += 1;
        },
        onUncertainStop: () => {
          uncertainStop += 1;
        },
      })
    ).rejects.toThrow(/timed out after 150ms/);

    expect(spawnedChild?.pid).toBeGreaterThan(0);
    expect(stopConfirmed).toBe(1);
    expect(uncertainStop).toBe(0);
    // Positively confirm the stalled operator process has exited (reaped after SIGKILL on POSIX).
    expect(spawnedChild?.exitCode !== null || spawnedChild?.signalCode !== null).toBe(true);
  });

  test('setInitialServerBrowserOrigin uncertain exit retains data roots while teardown still stops Web', async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const fakeChild = Object.assign(new InertChild({ exitOn: 'never' }), {
      pid: 42_424,
      stdout,
      stderr,
    });
    const uncertainError = new Error(
      'Detached Web process group teardown outcome is UNKNOWN: EPERM while delivering SIGTERM.'
    );
    let capturedUncertain: unknown = null;
    let webStopped = 0;
    let removedRoots = 0;

    const runWithStackTeardown = async () => {
      try {
        await setInitialServerBrowserOrigin('/inert/data-root', 'http://127.0.0.1:41002', {
          timeoutMs: 25,
          spawnChild: () => fakeChild as never,
          stopChild: async () => {
            throw uncertainError;
          },
          onUncertainStop: (error) => {
            capturedUncertain = error;
          },
        });
      } catch (error) {
        await teardownAfterFailure(error, async () => {
          await teardownIsolatedWebStack({
            processStops: [
              async () => {
                webStopped += 1;
              },
              ...(capturedUncertain !== null ? [() => Promise.reject(capturedUncertain)] : []),
            ],
            removeRoots: [
              async () => {
                removedRoots += 1;
              },
            ],
          });
        });
      }
    };

    let caught: unknown;
    try {
      await runWithStackTeardown();
    } catch (error) {
      caught = error;
    }

    expect(capturedUncertain).toBe(uncertainError);
    expect(webStopped).toBe(1);
    expect(removedRoots).toBe(0);
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as Error).message).toContain('timed out after 25ms');
    expect((caught as Error).message).toContain('UNKNOWN: EPERM');
  });

  test('setInitialServerBrowserOrigin keeps exact completed+origin check and confirms stop before throwing', async () => {
    for (const payload of [
      { status: 'completed', origin: 'http://127.0.0.1:49999' },
      { status: 'pending', origin: 'http://127.0.0.1:41003' },
    ]) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const fakeChild = Object.assign(new InertChild({ exitOn: 'SIGTERM' }), {
        pid: 42_425,
        stdout,
        stderr,
      });
      let stopConfirmed = 0;

      await expect(
        setInitialServerBrowserOrigin('/inert/data-root', 'http://127.0.0.1:41003', {
          timeoutMs: 1_000,
          spawnChild: () => {
            queueMicrotask(() => {
              stdout.end(JSON.stringify(payload));
              stderr.end();
              fakeChild.exitCode = 0;
              fakeChild.emit('close', 0, null);
            });
            return fakeChild as never;
          },
          stopChild: async () => undefined,
          onStopConfirmed: () => {
            stopConfirmed += 1;
          },
        })
      ).rejects.toThrow(/did not commit http:\/\/127\.0\.0\.1:41003/);

      expect(stopConfirmed).toBe(1);
    }
  });
});
