// The driver and detector rules use the same cfg(test)/trivia mask and
// balanced delimiters as the other Host checks. Offsets refer to real source.
export function checkSessionRules(file, source, text, closing, imports, flag) {
  const main = file === 'main.rs';
  const session = file.startsWith('session/');
  const monitor = file === 'epoch_runtime/epoch_coordinator.rs';
  const inspection = file === 'observe/live_inspection.rs';
  if (!main && !session && !monitor && !inspection) return;

  function blocks(body, pattern, visit, offset = 0) {
    for (const m of body.matchAll(pattern)) {
      const open = m.index + m[0].length - 1;
      visit(body.slice(open + 1, closing(body, open)), offset + open + 1, m[1]);
    }
  }
  function reject(body, offset, pattern, reason) {
    for (const m of body.matchAll(pattern)) flag('SC3', offset + m.index, reason);
  }
  if (inspection) {
    blocks(text, /\bimpl\s+InspectionState\s*\{/g, (impl, at) => {
      blocks(
        impl,
        /\bfn\s+close\s*\([^{};]*\{/g,
        (body, start) => {
          reject(
            body,
            start,
            /\b(?:try_)?(?:lock|read|write)\s*\(/g,
            'InspectionState::close must not acquire the snapshot lock'
          );
        },
        at
      );
    });
    return;
  }
  if (monitor) {
    // Check the first statement *inside* the observation branch, not some
    // earlier signal on another path in the surrounding monitor method.
    blocks(text, /\bimpl\s+(?:Drop\s+for\s+)?EpochMemberMonitor\s*\{/g, (impl, at) => {
      const first = (body, start) => {
        if (
          !/^[\s;]*(?:self\s*\.\s*member_failure_signal|worker_signal)\s*\.\s*fail\s*\(\s*\)\s*;/.test(
            body
          )
        )
          flag('SC3', start, 'signal Epoch failure before inspection, fence IO or join');
      };
      blocks(impl, /\bfn\s+(?:fence|stop|drop)\s*\([^{};]*\{/g, first, at);
      blocks(
        impl,
        /\bif\s+let\s+Some\s*\([^)]*\)\s*=\s*(?:Self\s*::\s*)?observe_members\s*\([^{};]*\{/g,
        first,
        at
      );
    });
    return;
  }
  if (main) reject(text, 0, /\btrip_closed\s*\(/g, 'driver must not trip the session by hand');

  const aliases = imports(text);
  blocks(text, /\bfn\s+(\w+)\b[^{};]*\{/g, (body, start, name) => {
    const inAttempt =
      /^(?:run_(?:session_)?attempt|run_readiness_(?:write|commit)|run_object_exchange)$/.test(
        name
      );
    // Census, connect and backoff run outside the attempt's lifetime.
    const scope = name === 'run_sessions' ? /'attempt\s*:\s*\{/.exec(body) : null;
    const begin = scope ? scope.index + scope[0].length : body.search(/\blet\s+session_result\b/);
    const end = scope ? closing(body, begin - 1) : body.search(/\bmatch\s+session_result\b/);
    if (main) {
      const cleanup = (part, at) =>
        reject(
          part,
          at,
          /\b(?:drain_for_terminal|drain_and_mint_token|join)\s*\(|\bcoordinator\s*\.\s*wait\s*\(|\b\w*(?:task|handle|join)\s*\.\s*await\b/g,
          'attempt cleanup and task joins belong after the attempt is dropped'
        );
      if (inAttempt) cleanup(body, start);
      if (name === 'run_sessions' && begin >= 0)
        cleanup(body.slice(begin, end < 0 ? undefined : end), start + begin);
    }
    if (file === transport && name === 'spawn_guarded_attempt_task') return;
    // Even an otherwise guarded task must not create its own second guard.
    for (const m of body.matchAll(/\b(\w+)\s*(?:::\s*(?:<[^;{}]+>\s*::\s*)?new\b|\{)/g)) {
      if ((aliases.get(m[1]) ?? m[1]).split('::').at(-1) === 'AttemptTaskGuard')
        flag(
          'SC3',
          start + m.index,
          'only spawn_guarded_attempt_task may construct AttemptTaskGuard'
        );
    }
    for (const call of body.matchAll(/\b(\w+)\s*\(/g)) {
      const target = (aliases.get(call[1]) ?? call[1]).split('::').at(-1);
      if (!['spawn', 'spawn_local', 'spawn_epoch_standing_task'].includes(target)) continue;
      const at = start + call.index;
      const open = at + call[0].length - 1;
      const raw = source.slice(open, closing(text, open) + 1);
      const inside = begin >= 0 && call.index > begin && (end < 0 || call.index < end);
      if (
        session ||
        inAttempt ||
        inside ||
        /\b(?:SessionAttempt|SessionLiveness)\b/.test(body) ||
        /"(?:nanocore-h2-driver|session\.(?:handshake|exchange|readiness_write))"/.test(raw)
      )
        flag('SC3', at, 'attempt tasks must use spawn_guarded_attempt_task');
    }
  });
}

const driver = 'main.rs';
const transport = 'session/nanocore_session.rs';
const supervisor = 'epoch_runtime/epoch_coordinator.rs';
const signal = 'self.member_failure_signal.fail();';
const endPair = (name, cleanup) => {
  const method = (body) =>
    'impl ' +
    (name === 'drop' ? 'Drop for ' : '') +
    'EpochMemberMonitor { fn ' +
    name +
    '(&mut self) { ' +
    body +
    ' } }';
  return ['SC3', supervisor, method(cleanup + signal), method(signal + cleanup)];
};
const worker = (body) =>
  'impl EpochMemberMonitor { fn start() { if let Some(exit) = Self::observe_members(rx) { ' +
  body +
  ' } } }';
const close = (body) => 'impl InspectionState { pub fn close(&self) { ' + body + ' } }';
export const sessionRuleSamples = [
  ['SC3', driver, 'fn end() { s.trip_closed(e); }', 'fn end() { drop(s); }'],
  ...[
    'coordinator.wait().await',
    'task.await',
    'pending.drain_for_terminal().await',
    'pending.drain_and_mint_token().await',
  ].map((call) => [
    'SC3',
    driver,
    'async fn run_attempt() { ' + call + '; }',
    'async fn run_sessions() { drop(attempt); ' + call + '; }',
  ]),
  [
    'SC3',
    driver,
    'async fn run_sessions() { let session_result = async { coordinator.wait().await }; }',
    'async fn run_sessions() { let session_result = drive().await; match session_result { _ => coordinator.wait().await } }',
  ],
  [
    'SC3',
    driver,
    "async fn run_sessions() { let x = 'attempt: { task.await; }; }",
    "async fn run_sessions() { let x = 'attempt: { attempt.spawn_exchange(); }; task.await; }",
  ],
  endPair('fence', 'inspection.close();'),
  endPair('stop', 'worker.join();'),
  endPair('drop', 'worker.join();'),
  [
    'SC3',
    supervisor,
    worker('inspection.close(); worker_signal.fail();'),
    worker('worker_signal.fail(); inspection.close();'),
  ],
  ...['lock', 'try_lock'].map((method) => [
    'SC3',
    'observe/live_inspection.rs',
    close('self.current.' + method + '();'),
    close('self.alive.store(false, Ordering::Release);'),
  ]),
  [
    'SC3',
    transport,
    'fn spawn_commit_readiness() { let guard = AttemptTaskGuard::new(live); }',
    'fn spawn_guarded_attempt_task<T>() { let guard = AttemptTaskGuard::new(live); }',
  ],
  [
    'SC3',
    transport,
    'use self::AttemptTaskGuard as Guard; fn task() { Guard::new(live); }',
    'fn task() { spawn_guarded_attempt_task(live); }',
  ],
  [
    'SC3',
    transport,
    'fn task() { let guard = AttemptTaskGuard { live }; }',
    'fn task() { guard.finish(result); }',
  ],
  [
    'SC3',
    driver,
    'fn spawn_guarded_attempt_task() { session::AttemptTaskGuard::new(live); }',
    'fn commit() { established.spawn_commit_readiness(work); }',
  ],
  [
    'SC3',
    transport,
    'fn handshake() { tokio::spawn(job); }',
    'fn handshake() { spawn_guarded_attempt_task(job); }',
  ],
  [
    'SC3',
    driver,
    'use tokio::spawn as launch; fn run_attempt() { launch(job); }',
    'fn run_attempt() { attempt.spawn_handshake(job); }',
  ],
  [
    'SC3',
    transport,
    'fn send() { AttemptRuntime::spawn_epoch_standing_task(label, f); }',
    'fn spawn_guarded_attempt_task() { AttemptRuntime::spawn_epoch_standing_task(label, f); }',
  ],
];
