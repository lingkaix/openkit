/* Test-only pass-through Main SQL observer; records scalar timings and counts without retaining SQL bindings or rows. */
'use strict';
const { writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { threadId } = require('node:worker_threads');

const schemaProbePattern =
  /\b(?:sqlite_master|sqlite_schema|__openkit_native_migrations|schema_migrations)\b/i;

function installMainSqlObserver() {
  const req = createRequire(path.resolve(__dirname, '../../package.json'));
  const Database = req('better-sqlite3');
  const probe = new Database(':memory:');
  const databasePrototype = Object.getPrototypeOf(probe);
  const statementPrototype = Object.getPrototypeOf(probe.prepare('SELECT 1'));
  probe.close();

  const state = {
    observerOn: process.env.LOPS_R2_OBSERVER === 'on',
    windowStart: Infinity,
    windowEnd: -Infinity,
    begin: [],
    busy: [],
    errors: [],
    commits: 0,
    prepares: 0,
    schemaProbes: 0,
    coverage: {
      mainThreadOnly: true,
      methods: ['prepare', 'exec', 'run', 'get', 'all', 'iterate.next'],
      controlErrorAccountingOn: true,
    },
  };
  globalThis.__lopsSql = state;

  const inWindow = (timestamp) => timestamp >= state.windowStart && timestamp < state.windowEnd;

  const recordError = (error) => {
    const now = performance.now();
    if (!inWindow(now)) return;
    const code =
      typeof error?.code === 'string' && /^(?:SQLITE_[A-Z0-9_]+)$/.test(error.code)
        ? error.code
        : 'OTHER';
    state.errors.push({ at: now, code });
    if (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_')) {
      state.busy.push({ at: now, code });
    }
  };

  if (process.env.ML_CALL_COUNT_FILE) {
    state.prepareCounts = Object.create(null);
    state.prepareTotal = 0;
    const dump = () => {
      try {
        writeFileSync(
          process.env.ML_CALL_COUNT_FILE,
          JSON.stringify({
            prepareTotal: state.prepareTotal,
            schemaProbes: state.schemaProbes,
            prepareCounts: state.prepareCounts,
          })
        );
      } catch {
        // Diagnostic output failure never alters observed execution.
      }
    };
    process.on('beforeExit', dump);
    process.on('SIGTERM', dump);
    process.on('SIGINT', dump);
  }

  const invoke = (fn, receiver, args, sql) => {
    const timed = state.observerOn;
    const start = timed ? performance.now() : 0;
    try {
      return Reflect.apply(fn, receiver, args);
    } catch (error) {
      recordError(error);
      throw error;
    } finally {
      if (timed && inWindow(start)) {
        if (/^\s*BEGIN\b/i.test(sql)) state.begin.push(performance.now() - start);
        if (/^\s*COMMIT\b/i.test(sql)) state.commits++;
        if (schemaProbePattern.test(sql)) state.schemaProbes++;
      }
    }
  };

  for (const name of ['prepare', 'exec']) {
    const original = databasePrototype[name];
    databasePrototype[name] = function (...args) {
      const sql = String(args[0] ?? '');
      const result = invoke(original, this, args, sql);
      if (name === 'prepare') {
        const now = performance.now();
        if (inWindow(now)) {
          state.prepares++;
          if (state.prepareCounts) {
            state.prepareTotal++;
            const key = sql.replace(/\s+/g, ' ').slice(0, 140);
            state.prepareCounts[key] = (state.prepareCounts[key] || 0) + 1;
          }
        }
      }
      return result;
    };
  }

  for (const name of ['run', 'get', 'all', 'iterate']) {
    const original = statementPrototype[name];
    statementPrototype[name] = function (...args) {
      const sql = this.source ?? '';
      const result = invoke(original, this, args, sql);
      if (name !== 'iterate') return result;
      const next = result.next;
      result.next = function (...nextArgs) {
        try {
          return Reflect.apply(next, this, nextArgs);
        } catch (error) {
          recordError(error);
          throw error;
        }
      };
      return result;
    };
  }
}

if (process.env.R2_CLOSE_CHANNEL && process.env.OPENKIT_R2_ATTR_OUTPUT_DIR) {
  require('./load-open-observer.cjs');
}

if (threadId === 0 && !globalThis.__lopsSql) {
  installMainSqlObserver();
}
