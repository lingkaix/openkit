#!/usr/bin/env node
/** NanoHost module graph and narrow source checks complement Rust privacy and clippy.
 * Scan declarations before removing test-only code. No filename suffix is an exemption.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSessionRules, sessionRuleSamples } from './check-host-session-rules.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const rootIndex = args.indexOf('--root');
const repoRoot = rootIndex === -1 ? defaultRoot : resolve(args[rootIndex + 1]);
const strict = args.includes('--strict');
const jsonOutput = args.includes('--json');

const srcDir = join(repoRoot, 'apps', 'nanohost', 'src');

function mask(source) {
  const trivia =
    /\/\/[^\n]*|\/\*|(?:br|r)(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\.|[^'\\\n])'/g;
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  let result = '';
  let last = 0;
  for (let match = trivia.exec(source); match; match = trivia.exec(source)) {
    if (match[0] === '/*') {
      const marker = /\/\*|\*\//g;
      marker.lastIndex = trivia.lastIndex;
      let depth = 1;
      while (depth) {
        const m = marker.exec(source);
        if (!m) throw new Error('unterminated Rust block comment');
        depth += m[0] === '/*' ? 1 : -1;
      }
      trivia.lastIndex = marker.lastIndex;
    }
    result +=
      source.slice(last, match.index) +
      blank(match[0] === '/*' ? source.slice(match.index, trivia.lastIndex) : match[0]);
    last = trivia.lastIndex;
  }
  return result + source.slice(last);
}

function closing(text, start) {
  const left = text[start];
  const right = { '{': '}', '(': ')', '[': ']' }[left];
  let depth = 1;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === left) depth++;
    if (text[i] === right && --depth === 0) return i;
  }
  throw new Error('unbalanced Rust delimiters');
}

function production(source) {
  let text = mask(source);
  const test =
    /#\s*\[\s*(?:cfg\s*\(\s*(?:test|all\s*\(\s*test\s*,[^\]]*\))\s*\)|(?:tokio\s*::\s*)?test(?:\s*\([^\]]*\))?)\s*\]/g;
  for (let match = test.exec(text); match; match = test.exec(text)) {
    const start = test.lastIndex;
    const declaration =
      /^\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|async|unsafe)\s+)*(?:fn|mod|impl|struct|enum|trait|use|let|static|type)\b/;
    const call = /^\s*(?:\w+\s*::\s*)*\w+\s*\(/.test(text.slice(start));
    const item = declaration.test(text.slice(start)) ? /[;{]/g : call ? /\(/g : /[;{},]/g;
    item.lastIndex = start;
    const boundary = item.exec(text);
    if (!boundary || boundary[0] === '}') continue;
    const end = 1 + ('{('.includes(boundary[0]) ? closing(text, boundary.index) : boundary.index);
    text =
      text.slice(0, match.index) +
      text.slice(match.index, end).replace(/[^\n]/g, ' ') +
      text.slice(end);
    test.lastIndex = end;
  }
  return text;
}

// Expand grouped imports as well as function, type and module aliases. Resolve
// call paths only, so an unused import alone cannot stand in for a bad call.
function imports(text, visit) {
  const names = new Map();
  function group(prefix, segment) {
    for (let i = 0; i < segment.length; ) {
      const stop = segment.slice(i).search(/[,{]/);
      const end = stop < 0 ? segment.length : i + stop;
      const path = prefix + segment.slice(i, end).trim();
      if (segment[end] === '{') {
        const close = closing(segment, end);
        group(path, segment.slice(end + 1, close));
        i = close + 1;
      } else {
        const [target, alias] = path.replace(/::self\b/, '').split(/\s+as\s+/);
        if (target && !target.endsWith('::')) visit?.(target);
        if (target && !target.endsWith('::') && !target.endsWith('*')) {
          names.set(alias ?? target.split('::').at(-1), target);
        }
        i = end + 1;
      }
    }
  }
  for (const m of text.matchAll(/\buse\s+([^;]+);/g)) group('', m[1].replace(/\s*::\s*/g, '::'));
  return names;
}

const groups = [
  'contract',
  'exec_core',
  'observe',
  'durable_store',
  'epoch_runtime',
  'session',
  'workers',
  'root',
];
const privateUnits = new Map([
  ['exec_core/kernel.rs', 'host_reducer_tests'],
  ['exec_core/credential_slots.rs', 'u3_slot_port_tests'],
  ['exec_core/staging.rs', 'u3_material_port_tests'],
  ['session/nanocore_session.rs', 'u3_collect_port_tests'],
  ['observe/telemetry.rs', 'u3_telemetry_port_tests'],
]);
const nestedUnits = new Set(['session/nanocore_session.rs', 'exec_core/credential_slots.rs']);
const testModules = new Set([
  'boundary_tests',
  'test_support',
  'test_points',
  ...privateUnits.values(),
]);
const groupOf = (file) => (file.includes('/') ? file.split('/')[0] : 'root');
const cfgTest = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/;
const moduleDecl = /((?:#\s*\[[^\]]*\]\s*)*)(pub(?:\s*\([^)]*\))?\s+)?mod\s+(\w+)\s*([;{])/g;

function walk(dir, sources) {
  for (const file of readdirSync(dir).sort()) {
    const path = join(dir, file);
    if (statSync(path).isDirectory()) walk(path, sources);
    else if (file.endsWith('.rs')) sources.set(relative(srcDir, path), readFileSync(path, 'utf8'));
  }
}

// Only files reached through a test module can be omitted. Production wins
// when one source file is named from both sides of the boundary.
function moduleFiles(sources, units) {
  const children = new Map(),
    fixtures = new Set(),
    live = new Set();
  for (const [file, source] of sources) {
    const masked = mask(source);
    const body = production(source);
    const edges = [];
    for (const m of masked.matchAll(moduleDecl)) {
      if (m[4] !== ';') continue;
      const attr = source.slice(m.index, m.index + m[1].length);
      const path = /\bpath\s*=\s*"([^"]+)"/.exec(attr)?.[1];
      const base = /(^|\/)(main|mod|lib)\.rs$/.test(file) ? posix.dirname(file) : file.slice(0, -3);
      const nested = nestedUnits.has(file) && privateUnits.get(file) === m[3];
      const dir = nested ? posix.join(base, 'tests') : posix.dirname(file);
      const relativePath = path ? posix.join(dir, path) : posix.join(base, `${m[3]}.rs`);
      const target = sources.has(relativePath) ? relativePath : posix.join(base, m[3], 'mod.rs');
      if (!sources.has(target)) continue;
      if (cfgTest.test(m[1]) || !body.slice(m.index, m.index + m[0].length).trim()) {
        fixtures.add(target);
        if (groupOf(file) !== 'root' && m[3] !== 'test_points') units.set(target, file);
      } else edges.push(target);
    }
    children.set(file, edges);
  }
  for (const file of ['main.rs', 'lib.rs']) if (sources.has(file)) live.add(file);
  for (const roots of [fixtures, live]) {
    for (const file of roots) for (const next of children.get(file) ?? []) roots.add(next);
  }
  return new Set([...fixtures].filter((file) => !live.has(file)));
}

// S5 owner list. The task and process exceptions are per function.
// File exceptions cover storage, networking, locks and clocks in the named owners.
const approvals = new Map();
function approve(file, ...sites) {
  if (!approvals.has(file)) approvals.set(file, new Set());
  for (const site of sites) approvals.get(file).add(site);
}
approve(
  'exec_core/attempt_runtime.rs',
  'spawn_inner',
  'spawn_reaper',
  'spawn_standing_service',
  'spawn_epoch_standing_task',
  'spawn_in_join_set',
  'dispatch_on_lane',
  'run_startup_block_in_place',
  'cleanup',
  'dispatch_isolated_cleanup',
  'dispatch_release_blocking',
  'spawn_epoch_blocking'
);
approve('exec_core/exec_ctx.rs', 'command_pgid', 'spawn_epoch_thread');
approve('exec_core/credential_slots.rs', 'spawn_slot_child');
approve('epoch_runtime/epoch_coordinator.rs', 'gateway_cert_command', 'spawn_member');
for (const file of [
  'exec_core/attempt_runtime.rs',
  'exec_core/exec_ctx.rs',
  'exec_core/receipt_store.rs',
  'exec_core/credential_slots.rs',
  'exec_core/staging.rs',
  'durable_store/image_store.rs',
  'durable_store/persistent_volume.rs',
  'durable_store/oci_archive.rs',
  'durable_store/collect_staging.rs',
  'epoch_runtime/credential_carrier.rs',
  'epoch_runtime/epoch_coordinator.rs',
  'epoch_runtime/epoch_evidence.rs',
  'epoch_runtime/source_projection.rs',
  'epoch_runtime/stop_verifier.rs',
  'epoch_runtime/docker_ingress.rs',
  'epoch_runtime/sandbox_bridge.rs',
  'epoch_runtime/openshell_client.rs',
  'epoch_runtime/fault.rs',
  'epoch_runtime/route_projection.rs',
  'epoch_runtime/standing_vault.rs',
  'epoch_runtime/start_barrier.rs',
  'epoch_runtime/docker_image.rs',
  'observe/live_inspection.rs',
  'observe/resource_summary.rs',
  'session/nanocore_session.rs',
  'workers/image_acquisition.rs',
  'workers/workspace_collect.rs',
  'workers/sandbox_worker.rs',
  'image_store_cli.rs',
  'main.rs',
])
  approve(file, '*');
const pure = new Set(['exec_core/kernel.rs', 'exec_core/host_control.rs', 'exec_core/driver.rs']);
// A private test may reach its own owner and the facades below it.
function unitImports(owner, text, report) {
  function inspect(path, index) {
    const [head, target] = path.split('::');
    if (
      head === 'crate' &&
      (!groups.includes(target) || groups.indexOf(target) >= groups.indexOf(groupOf(owner)))
    )
      report(index, `private test imports outside its owner: ${path}`);
    if (head === 'super' && target === 'super')
      report(index, 'private test reaches above its owner');
  }
  const body = text.replace(/\buse\s+[^;]+;/g, (statement, index) => {
    imports(statement, (path) => inspect(path, index));
    return statement.replace(/[^\n]/g, ' ');
  });
  for (const m of body.matchAll(/\b(?:crate|super)\s*::\s*\w+/g))
    inspect(m[0].replace(/\s/g, ''), m.index);
}

// A worker holding a watch read guard can stall publication on the loop.
// Check the readers, including those outside the synchronous call graph.
function checkWatchBorrows(text, flag) {
  if (!/\bwatch\b/.test(text)) return;
  const blocking =
    /\.\s*await\b|\b(?:lock|read|read_exact|read_to_end|read_to_string|write|write_all|flush|wait|join|recv|blocking_recv|blocking_send|block_on|sleep|park|recv_timeout)\s*\(|\b(?:fs|io)\s*::|\b(?:write|writeln|e?print(?:ln)?)!/;
  for (const m of text.matchAll(/\.\s*borrow(?:_and_update)?\s*\(\s*\)/g)) {
    const start = m.index + m[0].length;
    const tail = text.slice(start);
    const prefix = text.slice(0, m.index).split(/[;{}]/).at(-1);
    const binding =
      /\blet\s+(?:mut\s+)?(\w+)\s*(?::[^=]+)?=\s*(?:&\s*\*?\s*)?(?:\w+\s*\.\s*)*\w+\s*$/.exec(
        prefix
      );
    let end = start;
    if (/\b(?:if\s+let|while\s+let|match)\b/.test(prefix) && /^[^;{}]*\{/.test(tail)) {
      end = closing(text, start + tail.indexOf('{'));
    } else {
      // Temporaries end at the statement. Bound guards live to the end of
      // the enclosing block unless explicitly dropped first.
      const guard = binding?.[1];
      const held = guard && guard !== '_' && !/^\s*\.\s*(?:clone|to_owned)\s*\(\s*\)/.test(tail);
      const release = held && new RegExp(`\\bdrop\\s*\\(\\s*${guard}\\s*\\)`, 'y');
      for (; end < text.length && text[end] !== '}'; end++) {
        if (!held && text[end] === ';') break;
        if (release && text.startsWith('drop', end)) {
          release.lastIndex = end;
          if (release.test(text)) break;
        }
        if (text[end] === '{') end = closing(text, end);
      }
    }
    const wait = blocking.exec(text.slice(start, end));
    if (wait) flag('MG4', m.index, `watch borrow held across ${wait[0].trim()}`);
  }
}

function check(file, source, graph, allows = approvals) {
  const findings = [];
  const group = groupOf(file);
  const control = pure.has(file) || group === 'contract';
  const masked = mask(source);
  const text = production(source);
  function flag(rule, i, message) {
    findings.push({
      rule,
      file: `apps/nanohost/src/${file}`,
      line: source.slice(0, i).split('\n').length,
      scope: group === 'exec_core' ? 'l0-module' : 'legacy-module',
      message,
    });
  }
  function reject(rule, pattern, message, input = text) {
    for (const m of input.matchAll(pattern)) flag(rule, m.index, message);
  }

  // MG1 checks module declarations and paths even when a cfg block would hide them.
  for (const m of masked.matchAll(moduleDecl)) {
    const [, attrs, visibility, name, end] = m;
    const path = source.slice(m.index, m.index + attrs.length).match(/\bpath\s*=\s*"([^"]+)"/)?.[1];
    const test = cfgTest.test(attrs);
    const unit =
      privateUnits.get(file) === name &&
      (path === `${name}.rs` ||
        (name === 'host_reducer_tests' && path === '../host_reducer_tests.rs'));
    if (test && !visibility && group === 'root' && name === 'tests' && end === '{') continue;
    if (test && !visibility && group !== 'root') {
      if (name === 'tests' && end === '{') {
        const start = m.index + m[0].length;
        unitImports(file, masked.slice(start, closing(masked, start - 1)), (i, msg) =>
          flag('MG1', start + i, msg)
        );
        continue;
      }
      if (
        end === ';' &&
        ((name === 'fixtures' && (!path || /(?:^|\/)fixtures\.rs$/.test(path))) ||
          (path && name !== 'test_points' && /_tests\.rs$/.test(path)))
      )
        continue;
    }
    const rootTest = group === 'root' && ['test_support', 'boundary_tests'].includes(name);
    const points = file === 'exec_core/mod.rs' && name === 'test_points';
    if (
      end === ';' &&
      ((test && (points || (!visibility && rootTest))) ||
        (unit && !visibility && (test || !text.slice(m.index, m.index + m[0].length).trim())))
    )
      continue;
    if (test || testModules.has(name) || path?.endsWith('_tests.rs'))
      flag('MG1', m.index, 'test module outside its owner');
    if (name === 'stop_verifier' && file !== 'epoch_runtime/mod.rs')
      flag('MG1', m.index, 'stop_verifier belongs to epoch_runtime/mod.rs');
  }
  if (!groups.includes(group)) flag('MG1', 0, `unknown source group ${group}`);
  if (group === 'workers') {
    for (const m of text.matchAll(/\b(?:Shared)?EpochCoordinator\b/g))
      flag('MG1', m.index, 'workers receive individual ports from the root');
  }
  function dependency(path, index) {
    const parts = path.split('::');
    if (parts.includes('stop_verifier') && file !== 'epoch_runtime/mod.rs')
      flag('MG1', index, 'only epoch_runtime/mod.rs names stop_verifier');
    if (parts.some((p) => testModules.has(p))) flag('MG1', index, 'production names a test module');
    const head = parts[0];
    if (!['crate', 'super'].includes(head)) return;
    let target;
    if (head === 'crate') target = parts[1];
    else {
      const depth = file.split('/').length - (file.endsWith('/mod.rs') ? 1 : 0);
      if (parts.slice(0, depth).every((p) => p === 'super') && parts.length > depth)
        target = parts[depth];
    }
    if (file === 'exec_core/kernel.rs' && target !== 'contract')
      flag('MG1', index, 'kernel may only depend on contract');
    if (!target) return;
    const next = groups.includes(target) ? target : 'root';
    if (next === group) return;
    graph.get(group)?.add(next);
    if (groups.indexOf(next) >= groups.indexOf(group))
      flag('MG1', index, `upward edge ${group} -> ${next}`);
  }
  for (const m of text.matchAll(/\buse\s+([^;]+);/g)) {
    imports(m[0], (path) => {
      dependency(path, m.index);
      if (control && /^(?:std|tokio)::(?:fs|net)(?:::|$)/.test(path) && !isAddress(path))
        flag('MG4', m.index, 'I/O import in pure code');
    });
  }
  const expressions = text.replace(/\buse\s+[^;]+;/g, (s) => s.replace(/[^\n]/g, ' '));

  for (const m of masked.matchAll(/\binclude\s*!\s*\(/g)) {
    const end = closing(masked, m.index + m[0].length - 1);
    const arg = source.slice(m.index, end);
    if (/_tests\.rs|test_points\.rs|(?:test_support|boundary_tests)\//.test(arg))
      flag('MG1', m.index, 'test files must be declared as test modules');
  }

  // MG2. Inspect the original attributes before removing cfg(test) declarations.
  for (const m of masked.matchAll(
    /(?:#\s*\[[^\]]*\]\s*)+pub\b(?:\s*\([^)]*\))?\s+(\w+)\s+(\w+)/g
  )) {
    if (!cfgTest.test(m[0])) continue;
    const fixtureExport =
      file === `${group}/mod.rs` && m[1] === 'use' && /\bpub\s*\(\s*crate\s*\)/.test(m[0]);
    if (fixtureExport && !masked.slice(m.index, masked.indexOf(';', m.index)).includes('*'))
      continue;
    if (!(file === 'exec_core/mod.rs' && m[1] === 'mod' && m[2] === 'test_points'))
      flag('MG2', m.index, 'test visibility in a production file');
  }
  for (const m of text.matchAll(/\bpub\b(?:\s*\(\s*([^)]+)\))?\s*(\w+)?/g)) {
    const visibility = m[1]?.trim();
    const reexport = m[2] === 'use';
    if (reexport && text.slice(m.index, text.indexOf(';', m.index)).includes('*'))
      flag('MG2', m.index, 'glob re-export');
    if (visibility === 'super' || (group !== 'root' && visibility === `in crate::${group}`))
      continue;
    if (m[2] === 'mod') flag('MG2', m.index, 'public module');
    else if (
      visibility &&
      group !== 'root' &&
      !(file === `${group}/mod.rs` && reexport && visibility === 'crate')
    )
      flag('MG2', m.index, 'visibility outside a group facade');
  }

  // MG3. A function grant does not extend to the containing module.
  for (const m of text.matchAll(
    /#(!?)\s*\[\s*(?:cfg_attr\s*\([^\]]*?,\s*)?(?:allow|expect)\s*\(([^\]]*)\)\s*\]/g
  )) {
    if (
      !/\bclippy\s*::\s*(?:disallowed_methods|disallowed_types|all|restriction)\b|\bwarnings\b/.test(
        m[2]
      )
    )
      continue;
    const rest = text.slice(m.index + m[0].length);
    const fn =
      /^\s*(?:#\s*\[[^\]]*\]\s*)*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*fn\s+(\w+)/.exec(
        rest
      )?.[1];
    const site =
      m[1] &&
      !text
        .slice(0, m.index)
        .replace(/#!\[[^\]]+\]/g, '')
        .trim()
        ? '*'
        : fn;
    if (!site || !allows.get(file)?.has(site) || /\b(?:all|restriction|warnings)\b/.test(m[2]))
      flag('MG3', m.index, 'unlisted clippy allowance');
    else if (!/\breason\s*=/.test(m[2]) && !/\/\/[^\n]*\S\s*$/.test(source.slice(0, m.index)))
      flag('MG3', m.index, 'missing reason for clippy allowance');
  }

  // MG4. A renamed import or helper body is still part of the owner.
  checkWatchBorrows(text, flag);
  if (control) {
    reject(
      'MG4',
      /\b(?:async|await|Mutex|RwLock|Condvar|TcpStream|UnixStream|TcpListener|UnixListener)\b|\.\s*(?:lock|try_lock)\s*\(/g,
      'async, lock or I/O in pure code'
    );
  }
  function isAddress(path) {
    return /^std::net::(?:Ip(?:v[46])?Addr|SocketAddr(?:V[46])?)(?:::|$)/.test(path);
  }
  const aliases = imports(text);
  const retire =
    /^(?:(?:enqueue_)?ack_verified\w*|unlink\w*|finish_retired_unlinks|commit_retire_on_disk)$/;
  const receiptStore = file === 'exec_core/receipt_store.rs';
  if (file === 'exec_core/kernel.rs') {
    // Match the call in production code, then read its masked string argument.
    for (const m of text.matchAll(/\bget\s*\(/g)) {
      const start = m.index + m[0].length;
      if (/^\s*(?:&\s*)?(?:r(#*))?"neverStarted"\1\s*,?\s*\)/.test(source.slice(start)))
        flag('SC4', m.index, 'use SandboxLineage for never-started decisions');
    }
  }
  const staging = file === 'exec_core/staging.rs';
  const receipt = ['exec_core/receipt_store.rs', 'exec_core/guarded_mutation.rs'].includes(file);
  // R2-3 job-start permission and single blocking handover gate checks.
  reject(
    'SC3',
    /\b(?:ExecAbortReason\s*::\s*)?(?:EpochFailed|Cancelled|DeadlineExceeded)\b[^=>\n{};]*=>\s*(?:Ok\s*\(|true\b)/g,
    'abort reason mapped to permission'
  );
  reject(
    'SC3',
    /\brun_blocking_cleanup\b/g,
    'unchecked closure cleanup entry is forbidden; use CreateUnwind'
  );
  reject(
    'SC3',
    /\bCreateUnwindAction\b/g,
    'open CreateUnwindAction trait is forbidden; use closed CreateUnwind in sandbox_worker'
  );
  if (!['exec_core/attempt_runtime.rs', 'workers/sandbox_worker.rs'].includes(file)) {
    reject(
      'SC3',
      /\brun_create_unwind\b/g,
      'run_create_unwind may only be called from sandbox_worker CreateUnwind'
    );
    reject(
      'SC3',
      /\bAttemptHandle\s*<\s*true\s*>/g,
      'AttemptHandle<true> is restricted to Sandbox Create'
    );
  }
  if (file === 'workers/sandbox_worker.rs') {
    for (const m of text.matchAll(/\brun_create_unwind\s*\(/g)) {
      const args = text.slice(m.index, closing(text, m.index + m[0].length - 1) + 1);
      if (
        !/^\s*run_create_unwind\s*\(\s*label\s*,\s*move\s*\|\s*\|\s*self\s*\.\s*execute\s*\(\s*\)\s*\)\s*$/.test(
          args
        )
      )
        flag(
          'SC3',
          m.index,
          'run_create_unwind may only be called by CreateUnwind::run with self.execute()'
        );
    }
  }
  if (!['exec_core/attempt_runtime.rs', 'main.rs'].includes(file)) {
    reject(
      'SC3',
      /\bspawn_sandbox_create\b/g,
      'spawn_sandbox_create is restricted to Sandbox StartObject dispatch'
    );
  }
  checkSessionRules(file, source, text, closing, imports, flag);
  // R2-4 static rules: lock-free level-triggered SessionLiveness, sealed ConnectedSession /
  // SessionSender admission in session::nanocore_session (raw h2::client::SendRequest never leaves
  // session), bounded diagnostics, and local-writer-only join boundary.
  reject(
    'SC3',
    /\b(?:close_watch_abort|close_rx_mut|await_io_result|live_session_sender|ready_for_request|from_session_parts|from_admitted_session)\b/g,
    'legacy close_watch / close_rx / optional-close await / raw SendRequest escape is forbidden'
  );
  for (const m of text.matchAll(/\bspawn_epoch_standing_task\s*\(/g)) {
    const paren = m.index + m[0].length - 1;
    const raw = source.slice(m.index, closing(text, paren) + 1);
    if (/"session\.close_watch"/.test(raw))
      flag('SC3', m.index, 'legacy session.close_watch task is forbidden; use SessionLiveness');
  }
  for (const m of text.matchAll(/\bspawn_epoch_blocking\s*\(/g)) {
    const paren = m.index + m[0].length - 1;
    const raw = source.slice(m.index, closing(text, paren) + 1);
    if (/"(?:session\.reconnect_diag|inspection\.clear)"/.test(raw))
      flag(
        'MG4',
        m.index,
        'diagnostic writes and inspection drops must never use EPOCH_BLOCKING_TX'
      );
  }
  if (file !== 'session/nanocore_session.rs') {
    reject(
      'SC3',
      /\bh2\s*::\s*client\s*::\s*SendRequest\b/g,
      'raw h2::client::SendRequest must never leave session/nanocore_session.rs'
    );
    if (file !== 'epoch_runtime/route_projection.rs') {
      reject(
        'SC3',
        /\.\s*bind_transport\s*\(/g,
        'OuterRouteProjection::bind_transport is restricted to SessionSender::bind_route'
      );
    }
    if (file !== 'main.rs') {
      reject(
        'SC3',
        /\bConnectedSession\s*\{/g,
        'ConnectedSession construction is restricted to main.rs::connected_session'
      );
    }
  }
  reject(
    'SC3',
    /\b(?:READINESS_ACK_HOOK|fire_readiness_ack_hook|scope_readiness_ack|StartedReadinessWrite|arm_readiness_write|adopt_started_readiness_write)\b/g,
    'deleted R2-4 CR1 readiness ACK hook / arm helper must not be reintroduced'
  );
  if (file === 'session/nanocore_session.rs') {
    reject(
      'SC3',
      /\bfailure_tx\s*\.\s*send\s*\(/g,
      'SessionLiveness::trip must use failure_tx.send_replace(...) so an end before subscription is never lost'
    );
    let outsidePublishGate = text;
    for (const m of text.matchAll(/\bmod\s+session_publish_gate\s*\{/g)) {
      const open = m.index + m[0].length - 1;
      const close = closing(text, open);
      outsidePublishGate =
        outsidePublishGate.slice(0, open) +
        ' '.repeat(close - open + 1) +
        outsidePublishGate.slice(close + 1);
    }
    for (const m of outsidePublishGate.matchAll(/\btry_publish\s*\(/g))
      flag(
        'SC3',
        m.index,
        'SessionLiveness try_publish is restricted to session_publish_gate::admit_connected_session'
      );
    let outsideReadinessAck = text;
    for (const m of text.matchAll(/\bmod\s+readiness_ack\s*\{/g)) {
      const open = m.index + m[0].length - 1;
      const close = closing(text, open);
      outsideReadinessAck =
        outsideReadinessAck.slice(0, open) +
        ' '.repeat(close - open + 1) +
        outsideReadinessAck.slice(close + 1);
    }
    for (const m of outsideReadinessAck.matchAll(/\bVerifiedReadinessAck\s*::\s*from_204_eof\b/g))
      flag(
        'SC3',
        m.index,
        'VerifiedReadinessAck construction is restricted to readiness_ack 204 EOF verification'
      );
    let outsideAdmit = text;
    for (const m of text.matchAll(/\bpub\s+fn\s+admit_connected_session\b[^{};]*\{/g)) {
      const open = m.index + m[0].length - 1;
      const close = closing(text, open);
      outsideAdmit =
        outsideAdmit.slice(0, open) + ' '.repeat(close - open + 1) + outsideAdmit.slice(close + 1);
    }
    for (const m of outsideAdmit.matchAll(
      /\bSessionSender\s*::\s*new\b|\bConnectedSession\s*\{|\bControlEvent\s*::\s*SessionConnected\b/g
    ))
      flag(
        'SC3',
        m.index,
        'SessionSender construction, ConnectedSession construction, and SessionConnected emission are restricted to admit_connected_session'
      );
    let outsideBindRoute = text;
    for (const m of text.matchAll(/\bpub\s+fn\s+bind_route\b[^{};]*\{/g)) {
      const open = m.index + m[0].length - 1;
      const close = closing(text, open);
      outsideBindRoute =
        outsideBindRoute.slice(0, open) +
        ' '.repeat(close - open + 1) +
        outsideBindRoute.slice(close + 1);
    }
    for (const m of outsideBindRoute.matchAll(/\.\s*bind_transport\s*\(/g))
      flag(
        'SC3',
        m.index,
        'OuterRouteProjection::bind_transport is restricted to ConnectedSession::bind_route'
      );
    for (const m of text.matchAll(/\bspawn_epoch_standing_task\s*\(/g)) {
      const paren = m.index + m[0].length - 1;
      const end = closing(text, paren);
      const raw = source.slice(m.index, end + 1);
      if (!/"nanocore-h2-driver"/.test(raw)) continue;
      const body = text.slice(m.index, end + 1);
      for (const bad of body.matchAll(
        /\b(?:stderr|eprintln\s*!|spawn_epoch_blocking)\b|\.\s*(?:try_lock|lock|join)\s*\(/g
      ))
        flag(
          'MG4',
          m.index + bad.index,
          `nanocore-h2-driver root must stay lock-free and never touch stderr/lock/join (${bad[0]})`
        );
    }
    for (const m of text.matchAll(/\bfn\s+(finish|drop)\s*\([^{};]*\{/g)) {
      const open = m.index + m[0].length - 1;
      const body = text.slice(open, closing(text, open) + 1);
      const tripAt = body.indexOf('self.liveness.trip(');
      if (tripAt < 0) continue;
      const beforeTrip = body.slice(0, tripAt);
      for (const bad of beforeTrip.matchAll(
        /\b(?:stderr|eprintln\s*!|enqueue_diagnostic_line|spawn_epoch_blocking)\b|\.\s*(?:try_lock|lock|join)\s*\(/g
      ))
        flag(
          'MG4',
          open + bad.index,
          `H2DriverLivenessGuard::${m[1]} must trip SessionLiveness before ${bad[0]}`
        );
    }
  }
  if (file === 'exec_core/exec_ctx.rs') {
    for (const m of text.matchAll(
      /\bfn\s+close\s*\(\s*&self\s*,\s*reason\s*:\s*String\s*\)\s*\{/g
    )) {
      const open = m.index + m[0].length - 1;
      const body = text.slice(open, closing(text, open) + 1);
      const hookAt = body.indexOf('self.session_end_hook');
      const notifyAt = body.indexOf('self.notify.notify_waiters()');
      if (notifyAt >= 0 && (hookAt < 0 || hookAt > notifyAt))
        flag(
          'SC3',
          open + notifyAt,
          'EpochCancelInner::close must trip session_end_hook before notify_waiters/monitor_wake'
        );
    }
  }
  if (file === 'main.rs') {
    for (const m of text.matchAll(/\bspawn_epoch_blocking\s*\(\s*"commit-readiness"/g))
      flag(
        'SC3',
        m.index,
        'bare spawn_epoch_blocking("commit-readiness") is forbidden in main.rs; use EstablishedOuterSession::spawn_commit_readiness'
      );
    for (const m of text.matchAll(
      /\bpub\s*\(\s*super\s*\)\s+async\s+fn\s+run_readiness_write\b[^{};]*\{/g
    )) {
      const open = m.index + m[0].length - 1;
      const body = text.slice(open, closing(text, open) + 1);
      for (const bad of body.matchAll(/\brecord_readiness_async\b/g))
        flag(
          'SC3',
          open + bad.index,
          'run_readiness_write must adopt the task started atomically at readiness ACK, not spawn a deferred write'
        );
    }
    reject(
      'SC3',
      /\bControlEvent\s*::\s*SessionConnected\b/g,
      'ControlEvent::SessionConnected may only be emitted by EstablishedOuterSession::admit_connected_session'
    );
    let outsideConnected = text;
    for (const m of text.matchAll(/\bmod\s+connected_session\s*\{/g)) {
      const open = m.index + m[0].length - 1;
      const close = closing(text, open);
      outsideConnected =
        outsideConnected.slice(0, open) +
        ' '.repeat(close - open + 1) +
        outsideConnected.slice(close + 1);
    }
    for (const m of outsideConnected.matchAll(/\bConnectedSession\s*\{/g))
      flag(
        'SC3',
        m.index,
        'ConnectedSession construction is restricted to admit_connected_session'
      );
    for (const m of text.matchAll(/\basync\s+fn\s+run_sessions\b[^{};]*\{/g)) {
      const open = m.index + m[0].length - 1;
      const body = text.slice(open, closing(text, open) + 1);
      for (const bad of body.matchAll(/\b(?:spawn_epoch_blocking|record_readiness_async)\b/g))
        flag(
          'SC3',
          open + bad.index,
          `run_sessions must route local writers through PendingSessionLocalWork (${bad[0]})`
        );
      const establishAt = body.indexOf('EstablishedOuterSession::establish(');
      const afterEstablish = establishAt >= 0 ? body.slice(establishAt) : '';
      const sessionEndAt = afterEstablish.indexOf('match session_result');
      const establishedWindow = sessionEndAt >= 0 ? afterEstablish.slice(0, sessionEndAt) : '';
      const firstAwaitEnd = establishedWindow.indexOf('let established =');
      if (firstAwaitEnd >= 0) {
        const afterHandshakeAwait = establishedWindow.slice(
          establishedWindow.indexOf('};', firstAwaitEnd) + 2
        );
        for (const bad of afterHandshakeAwait.matchAll(/\bawait_unconnected_io\b/g))
          flag(
            'SC3',
            open + establishAt + establishedWindow.indexOf('};', firstAwaitEnd) + 2 + bad.index,
            'post-establish waits must use await_established_io selecting on SessionLiveness'
          );
      }
    }
  }
  if (file === 'exec_core/attempt_runtime.rs') {
    reject('SC3', /\b(?:abort_on_epoch|is_release)\b/g, 'legacy lane/epoch permission bypass');
    const allowedCatchUnwind = new Set([
      'invoke_claimed_job',
      'run_create_unwind',
      'dispatch_isolated_cleanup',
      'dispatch_release_blocking',
      'spawn_epoch_blocking',
    ]);
    const allowedFnOnceCall = new Set([
      'invoke_claimed_job',
      'spawn',
      'spawn_sandbox_create',
      'spawn_inner',
      'spawn_epoch_blocking',
      'dispatch_isolated_cleanup',
      'dispatch_release_blocking',
      'run_scoped_thread',
      'run_startup_block_in_place',
    ]);
    const allowedLaneRead = new Set(['dispatch_on_lane', 'spawn_inner']);
    for (const m of text.matchAll(/\bfn\s+(\w+)\b([^{};]*)\{/g)) {
      const fnName = m[1];
      const sig = m[2];
      const open = m.index + m[0].length - 1;
      const body = text.slice(open, closing(text, open) + 1);
      if (!allowedCatchUnwind.has(fnName) && /\bcatch_unwind\s*\(/.test(body))
        flag('SC3', m.index, `second blocking callback invocation in ${fnName}`);
      if (
        !allowedFnOnceCall.has(fnName) &&
        /\bf\s*:\s*F\b/.test(sig) &&
        /\bFnOnce\b/.test(sig) &&
        /\bf\s*\(\s*\)/.test(body)
      )
        flag('SC3', m.index, `direct callback call f() outside invoke_claimed_job in ${fnName}`);
      if (!allowedLaneRead.has(fnName) && /(?:\.\s*lane\b|\bBlockingLane\s*::)/.test(body))
        flag('SC3', m.index, `lane read outside capacity selection in ${fnName}`);
    }
  }

  for (const m of expressions.matchAll(/\b(?:\w+\s*::\s*)*\w+/g)) {
    const parts = m[0].replace(/\s/g, '').split('::');
    if (parts.length > 1 || testModules.has(parts[0])) dependency(parts.join('::'), m.index);
    const path = [aliases.get(parts[0]) ?? parts[0], ...parts.slice(1)].join('::');
    if (control && /^(?:std|tokio)::(?:fs|net)(?:::|$)/.test(path) && !isAddress(path))
      flag('MG4', m.index, 'I/O in pure code');
    const name = path.split('::').at(-1);
    const before = text.slice(Math.max(0, m.index - 70), m.index);
    const after = text.slice(m.index + m[0].length);
    const call = /^\s*(?:::\s*<[^;(){}]*>)?\s*\(/.test(after);
    if (!receiptStore) {
      if (retire.test(name)) flag('SC4', m.index, 'receipt retirement outside receipt_store.rs');
      // Other stores also remove files. Check the target of remove_file.
      if (name === 'remove_file' && call) {
        const open = m.index + m[0].length + after.indexOf('(');
        const end = closing(text, open);
        if (
          /receipt|record_path/i.test(text.slice(open, end)) ||
          /"[^"\n]*\breceipts\b/.test(source.slice(open, end))
        )
          flag('SC4', m.index, 'receipt unlink outside receipt_store.rs');
      }
    }
    if (/\bfn\s*$/.test(before)) continue;
    if (
      (group === 'workers' ||
        group === 'durable_store' ||
        file === 'observe/resource_summary.rs') &&
      name === 'spawn_epoch_blocking'
    )
      flag(
        'SC3',
        m.index,
        'spawn_epoch_blocking forbidden in workers, durable_store, or resource_summary'
      );
    if (
      (group === 'workers' || group === 'root') &&
      /^(?:timeout|timeout_at|sleep|sleep_until|interval)$/.test(name) &&
      (call || path.includes('::')) &&
      !(
        file === 'main.rs' &&
        /\breview_tick\s*=\s*$/.test(before) &&
        path === 'tokio::time::interval'
      )
    )
      flag('SC3', m.index, 'worker timer outside exec_ctx');
    if (
      !receipt &&
      /^(?:write_(?:settled|admitted)(?:_async)?|guarded_write_\w+|write_admitted_if_permitted)$/.test(
        name
      )
    )
      flag('SC4', m.index, 'receipt writer reference outside owner');
    if (!staging && /^with_unsealed_(?:bytes|utf8)$/.test(name) && !call)
      flag('SC6', m.index, 'unsealed callback reference outside staging');
  }
  if (!staging) {
    reject(
      'SC6',
      /\b(?:Zeroizing\w*|RegisterSecret)\b/g,
      'material must be registered synchronously in staging'
    );
    for (const m of text.matchAll(/\bwith_unsealed_(?:bytes|utf8)\s*\(/g)) {
      const args = text.slice(m.index, closing(text, m.index + m[0].length - 1));
      const constructors = args.matchAll(/\b(\w+)\s*::\s*from\b/g);
      const owned = [...constructors].some(([, name]) =>
        /(?:^|::)(?:String|Vec|From)$/.test(aliases.get(name) ?? name)
      );
      if (owned || /\b(?:to_vec|to_owned|to_string|clone|SecretBuf)\b/.test(args))
        flag('SC6', m.index, 'copy of revocable material');
    }
  }

  return findings;
}

const samples = [
  ['MG2', 'workers/image.rs', 'pub(crate) type X = u8;', 'pub(in crate::workers) type X = u8;'],
  [
    'MG2',
    'observe/mod.rs',
    '#[cfg(test)] pub(crate) use telemetry::*;',
    '#[cfg(test)] pub(crate) use telemetry::provider_for_endpoint;',
  ],
  [
    'MG1',
    'main.rs',
    '#[cfg(test)] mod other_tests;',
    '#[cfg(test)] mod tests { use crate::boundary_tests::Helper; }',
  ],
  [
    'MG1',
    'observe/owner.rs',
    '#[cfg(test)] mod tests { use crate::workers::Helper; }',
    '#[cfg(test)] mod tests { use super::*; use crate::contract::Spec; }',
  ],
  [
    'MG1',
    'exec_core/owner.rs',
    '#[cfg(test)] mod tests { fn test() { crate::runtime::foo(); } }',
    '#[cfg(test)] mod tests { fn test() { super::foo(); } }',
  ],
  ['MG2', 'workers/image.rs', 'pub(in crate::other) struct Item;', 'pub struct Item;'],
  ['MG2', 'workers/image.rs', '#[cfg(test)] pub fn helper() {}', '#[cfg(test)] mod fixtures;'],
  [
    'MG1',
    'workers/tool.rs',
    'fn f(){ if ready() { crate::exec_core::test_points::pause(); } }',
    'fn f(){ #[cfg(test)] if ready() { crate::exec_core::test_points::pause(); } }',
  ],
  [
    'MG1',
    'workers/tool.rs',
    'fn f(){ call(a, crate::exec_core::test_points::Kind::A); }',
    'fn f(){ #[cfg(test)] call(a, crate::exec_core::test_points::Kind::A); }',
  ],
  [
    'MG1',
    'observe/metrics.rs',
    'use crate::{workers::*, contract::Data};',
    'use crate::{exec_core::Id, contract::Data};',
  ],
  ['MG1', 'observe/sub.rs', 'use super::super::workers::Job;', 'use super::Metric;'],
  [
    'MG4',
    'contract/addr.rs',
    'fn run() { std::net::TcpStream::connect(a); }',
    'fn parse() { a.parse::<std::net::Ipv6Addr>(); }',
  ],
  [
    'MG1',
    'session/nanocore_session.rs',
    '#[cfg(test)] mod tests { #[path = "other_tests.rs"] mod other; }',
    '#[cfg(test)] mod tests { #[path = "u3_collect_port_tests.rs"] mod u3_collect_port_tests; }',
  ],
  ['MG1', 'contract/helper.rs', 'use crate::{session::Driver as D};', 'use super::Thing;'],
  [
    'MG1',
    'observe/cache_tests.rs',
    'fn helper() { crate::workers::run(); }',
    'fn renamed() { crate::contract::decode(); }',
  ],
  ['MG1', 'exec_core/kernel.rs', 'use super::host_control::Attempt;', 'use crate::contract::Spec;'],
  ['MG1', 'epoch_runtime/helper.rs', 'use super::stop_verifier::Verifier;', 'use super::Evidence;'],
  [
    'MG1',
    'workers/worker.rs',
    'macro_rules! go { () => { crate::test_support::run() } }',
    'macro_rules! go { () => { crate::session::send() } }',
  ],
  [
    'MG1',
    'exec_core/kernel.rs',
    '#[cfg(test)] #[path = "other_tests.rs"] pub mod other;',
    '#[cfg(test)] #[path = "../host_reducer_tests.rs"] mod host_reducer_tests;',
  ],
  ['MG1', 'exec_core/mod.rs', 'mod test_points;', '#[cfg(test)] pub(crate) mod test_points;'],
  [
    'MG1',
    'workers/helper.rs',
    'include!("helper_tests.rs");',
    'const DOC: &str = "helper_tests.rs";',
  ],
  ['MG2', 'workers/mod.rs', 'pub(super) use image::*;', 'pub(super) use image::Name;'],
  ['MG2', 'exec_core/mod.rs', 'pub(crate) use kernel::*;', 'pub(crate) use kernel::Exit;'],
  ['MG2', 'workers/mod.rs', 'pub(crate) mod image;', 'mod image;'],
  ['MG2', 'workers/helper.rs', 'pub(crate) fn f() {}', 'pub(super) fn f() {}'],
  ['MG2', 'main.rs', '#[cfg(test)] pub(crate) fn helper() {}', '#[cfg(test)] fn helper() {}'],
  [
    'MG3',
    'workers/tool.rs',
    '// task\n#[allow(clippy::disallowed_methods)] fn extra() {}',
    '// task\n#[allow(clippy::disallowed_methods)] fn launch() {}',
  ],
  [
    'MG3',
    'exec_core/receipt_store.rs',
    '#![allow(clippy::disallowed_methods)]',
    '// writer\n#![allow(clippy::disallowed_methods)]',
  ],
  ['MG3', 'workers/tool.rs', '// task\n#![allow(clippy::disallowed_methods)]', 'fn helper() {}'],
  ['MG4', 'exec_core/driver.rs', 'fn f() { io.await; }', 'fn f() { let _ = "io.await"; }'],
  ['MG4', 'exec_core/kernel.rs', 'use std::{sync::Mutex as M};', 'use std::sync::Arc;'],
  [
    'MG4',
    'exec_core/host_control.rs',
    'fn helper() { state.lock(); }',
    'fn helper() { state.snapshot(); }',
  ],
  ['MG4', 'contract/decode.rs', 'use std::{fs as files};', 'use std::{fmt as show};'],
  ['MG4', 'exec_core/driver.rs', 'use tokio::net::TcpStream;', 'use crate::contract::Spec;'],
  [
    'MG4',
    'epoch_runtime/route.rs',
    'async fn read(rx: watch::Receiver<Route>) { let view = rx.borrow(); next().await; }',
    'async fn read(rx: watch::Receiver<Route>) { let view = rx.borrow().clone(); next().await; }',
  ],
  [
    'MG4',
    'observe/state.rs',
    'fn read(rx: watch::Receiver<State>) { let g = rx.borrow_and_update(); log.lock(); }',
    'fn read(rx: watch::Receiver<State>) { let g = rx.borrow_and_update(); drop(g); log.lock(); }',
  ],
  [
    'MG4',
    'epoch_runtime/route.rs',
    'async fn read(rx: watch::Receiver<Route>) { if let Some(v) = rx.borrow().as_ref() { send(v).await; } }',
    'async fn read(rx: watch::Receiver<Route>) { let v = { let g = rx.borrow(); g.clone() }; send(v).await; }',
  ],
  [
    'MG4',
    'observe/state.rs',
    'fn check(rx: watch::Receiver<State>) { let g = rx.borrow(); if done { drop(g); } fs::read(path); }',
    'fn check(rx: watch::Receiver<State>) { let g = rx.borrow(); drop(g); fs::read(path); }',
  ],
  [
    'MG4',
    'epoch_runtime/route.rs',
    'async fn relay(rx: watch::Receiver<Route>) { send(&rx.borrow()).await; }',
    'async fn relay(rx: watch::Receiver<Route>) { let v = rx.borrow().clone(); send(&v).await; }',
  ],
  [
    'MG4',
    'observe/state.rs',
    'fn check(rx: watch::Receiver<State>) { let g = rx.borrow(); sink.write_all(&g); }',
    'fn check(rx: watch::Receiver<State>) { let v = rx.borrow().clone(); sink.write_all(&v); }',
  ],
  [
    'SC3',
    'workers/transfer.rs',
    'use tokio::time::sleep as wait; fn f() { let later = wait; }',
    'fn f() { ctx.check(); }',
  ],
  ['SC3', 'workers/transfer.rs', 'fn f() { client.timeout(d); }', 'fn f() { client.build(); }'],
  [
    'MG1',
    'workers/tool.rs',
    'use crate::epoch_runtime::{EpochCoordinator as Owner}; fn build(c: &Owner) {}',
    'use crate::epoch_runtime::{StandingResourceVault as Vault}; fn build(v: &Vault) {}',
  ],
  [
    'MG1',
    'workers/tool.rs',
    'fn build(c: &crate::epoch_runtime::EpochCoordinator) {}',
    '#[cfg(test)] fn sample(c: &crate::epoch_runtime::EpochCoordinator) {}',
  ],
  [
    'SC4',
    'workers/tool.rs',
    'fn f() { store.write_admitted(key); }',
    'fn f() { store.lookup_receipt(id); }',
  ],
  [
    'SC4',
    'workers/tool.rs',
    'use crate::exec_core::{write_settled_async as settle}; fn f() { let put = settle; }',
    'fn f() { observe(); }',
  ],
  [
    'SC4',
    'workers/tool.rs',
    'fn f() { let put = Store::write_admitted_async; }',
    'fn f() { let read = Store::readback; }',
  ],
  [
    'SC4',
    'workers/tool.rs',
    'fn f() { store.ack_verified(key, epoch); }',
    '#[cfg(test)] fn fixture() { store.ack_verified(key, epoch); }',
  ],
  [
    'SC4',
    'exec_core/guarded_mutation.rs',
    'fn f() { store.ack_verified_async(key, epoch); }',
    'fn f() { store.enqueue_retire(permit); }',
  ],
  [
    'SC4',
    'workers/tool.rs',
    'fn f() { let retire = SharedReceiptStore::enqueue_ack_verified; }',
    'fn f() { let retire = SharedReceiptStore::enqueue_retire; }',
  ],
  [
    'SC4',
    'workers/tool.rs',
    'use std::fs::remove_file as erase; fn f() { erase(store.record_path(q)); }',
    'fn f() { std::fs::remove_file(staging_file); }',
  ],
  [
    'SC4',
    'workers/tool.rs',
    'fn f() { fs::remove_file(root.join("receipts").join(q)); }',
    'fn f() { fs::remove_file(root.join("scratch").join(q)); }',
  ],
  [
    'SC4',
    'workers/tool.rs',
    'fn f() { libc::unlink(path); }',
    'fn f() { store.lookup_receipt(q); }',
  ],
  [
    'SC4',
    'exec_core/kernel.rs',
    'fn f() { detail.get("neverStarted"); }',
    'fn f() { detail.get("phase"); json!({"neverStarted": true}); }',
  ],
  [
    'SC4',
    'exec_core/kernel.rs',
    'fn f() { detail.get(r#"neverStarted"#); }',
    'fn f() { /* detail.get("neverStarted") */ match lineage { _ => {} } }',
  ],
  [
    'SC6',
    'workers/transfer.rs',
    'fn f() { view.with_unsealed_utf8(|s| s.to_owned()); }',
    'fn f() { view.is_sealed(); }',
  ],
  [
    'SC6',
    'workers/helper.rs',
    'use std::vec::Vec as Owned; fn f() { view.with_unsealed_bytes(|b| Owned::from(b)); }',
    'fn f() { view.zero_now(); }',
  ],
  [
    'SC6',
    'workers/helper.rs',
    'fn f() { let read = View::with_unsealed_bytes; }',
    'fn f() { view.is_sealed(); }',
  ],
  // R2-3 static rule red/green samples (items 6.1..6.5)
  [
    'SC3',
    'exec_core/attempt_runtime.rs',
    'fn run_alt<T, F: FnOnce() -> T>(f: F) -> std::thread::Result<T> { std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) }',
    'fn invoke_claimed_job<T, F: FnOnce() -> T>(f: F) -> std::thread::Result<T> { std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) }',
  ],
  [
    'SC3',
    'exec_core/attempt_runtime.rs',
    'fn run_blocking_inner<T, F: FnOnce() -> T>(&self, f: F) -> T { f() }',
    'fn run_blocking_inner<T, F: FnOnce() -> T>(&self, f: F) { let _ = invoke_claimed_job(f); }',
  ],
  [
    'SC3',
    'exec_core/attempt_runtime.rs',
    'impl AttemptHandle { fn run_blocking_inner(&self) { if matches!(self.lane, BlockingLane::Release) {} } }',
    'impl AttemptHandle { fn dispatch_on_lane(&self) { match self.lane { BlockingLane::Release => {}, BlockingLane::Ordinary => {} } } }',
  ],
  [
    'SC3',
    'exec_core/attempt_runtime.rs',
    'fn check(r: Result<(), ExecAbortReason>) -> Result<(), ExecAbortReason> { match r { Err(ExecAbortReason::EpochFailed) => Ok(()), other => other } }',
    'fn check(r: Result<(), ExecAbortReason>) -> Result<(), ExecAbortReason> { r }',
  ],
  [
    'SC3',
    'observe/resource_summary.rs',
    'fn probe() { let _ = crate::exec_core::AttemptRuntime::spawn_epoch_blocking("docker-metadata", move || {}); }',
    'async fn probe(h: &AttemptHandle) { let _ = h.run_blocking_capped(cap, "docker-metadata", move |_ctx| {}).await; }',
  ],
  [
    'SC3',
    'workers/tool.rs',
    'use crate::exec_core::spawn_epoch_blocking as bg; fn run() { let _ = bg("x", move || {}); }',
    'async fn run(h: &AttemptHandle) { let _ = h.run_blocking("x", move || {}).await; }',
  ],
  [
    'SC3',
    'durable_store/persistent_volume.rs',
    'fn purge() { let _ = crate::exec_core::AttemptRuntime::spawn_epoch_blocking("purge", move || {}); }',
    'async fn purge(h: &AttemptHandle) { let _ = h.run_blocking("storage.purge", move || {}).await; }',
  ],
  [
    'SC3',
    'workers/sandbox_worker.rs',
    'async fn unwind(h: &AttemptHandle) { let _ = h.run_blocking_cleanup("x", move || {}).await; }',
    'async fn unwind(h: &AttemptHandle<true>, action: CreateUnwind) { let _ = action.run(h).await; }',
  ],
  [
    'SC3',
    'workers/sandbox_worker.rs',
    'async fn unwind(h: &AttemptHandle<true>) { let _ = h.run_create_unwind("x", move || {}).await; }',
    'async fn run(self, handle: &AttemptHandle<true>) { let label = self.label(); let _ = handle.run_create_unwind(label, move || self.execute()).await; }',
  ],
  [
    'SC3',
    'workers/image_acquisition.rs',
    'async fn bypass(h: &AttemptHandle) { let _ = h.run_create_unwind("probe", move || {}).await; }',
    'async fn inspect(h: &AttemptHandle) { let _ = h.run_blocking("image.inspect", move || {}).await; }',
  ],
  [
    'SC3',
    'workers/image_acquisition.rs',
    'async fn check(h: &AttemptHandle<true>) {}',
    'async fn check(h: &AttemptHandle) {}',
  ],
  [
    'SC3',
    'workers/image_acquisition.rs',
    'fn check(r: &AttemptRuntime) { r.spawn_sandbox_create(g, l, w); }',
    'fn check(r: &AttemptRuntime) { r.spawn(g, l, w); }',
  ],
  ...sessionRuleSamples,
  // R2-4 static rule red/green samples
  [
    'MG4',
    'session/nanocore_session.rs',
    'fn start() { let _ = spawn_epoch_standing_task("nanocore-h2-driver", async move { let r = c.await; let _ = writeln!(std::io::stderr().lock(), "x"); r }); }',
    'fn spawn_guarded_attempt_task() { let _ = spawn_epoch_standing_task("nanocore-h2-driver", async move { let r = c.await; guard.finish(&r); r }); }',
  ],
  [
    'MG4',
    'session/nanocore_session.rs',
    'impl Guard { fn finish(self) { enqueue_diagnostic_line("x".into()); self.liveness.trip(err); } }',
    'impl Guard { fn finish(self) { self.liveness.trip(err); enqueue_diagnostic_line("x".into()); } }',
  ],
  [
    'SC3',
    'main.rs',
    'fn f() { let c = ConnectedSession { established, sender, authority }; }',
    'mod connected_session { fn f() { let c = ConnectedSession { established, sender, authority }; } }',
  ],
  [
    'SC3',
    'main.rs',
    'fn f() { let ev = ControlEvent::SessionConnected { physical_epoch, connection_generation: 1, receipt_store_id }; }',
    'fn f() { let _ = established.admit_connected_session(&mut control, &mf, authority, pe, rs, now); }',
  ],
  [
    'SC3',
    'session/nanocore_session.rs',
    'fn bypass() { let _ = SessionSender::new(s, flag, cancel); }',
    'pub fn admit_connected_session() { let _ = SessionSender::new(s, flag, cancel); }',
  ],
  [
    'SC3',
    'session/nanocore_session.rs',
    'fn trip(&self, f: OuterSessionFailure) { let _ = self.inner.failure_tx.send(Some(f)); }',
    'fn trip(&self, f: OuterSessionFailure) { self.inner.failure_tx.send_replace(Some(f)); }',
  ],
  [
    'SC3',
    'main.rs',
    'fn bypass(r: &OuterRouteProjection) { let _ = r.bind_transport(1, "http://a", flag, cancel, f); }',
    'fn ok(c: &ConnectedSession, r: &OuterRouteProjection) { let _ = c.bind_route(r); }',
  ],
  [
    'SC3',
    'main.rs',
    'fn f() { if let Ok(_) = established.close_rx_mut().try_recv() {} }',
    'fn f() { if established.is_closed() {} }',
  ],
  [
    'SC3',
    'main.rs',
    'fn f() { let _ = established.live_session_sender(); }',
    'fn f() { let _ = established.is_closed(); }',
  ],
  [
    'SC3',
    'main.rs',
    'async fn run_sessions() { let _ = AttemptRuntime::spawn_epoch_blocking("commit-readiness", move || {}); }',
    'mod local_work { fn start() { let _ = established.spawn_commit_readiness(move || Ok(())); } } async fn run_sessions() { pending.run_readiness_commit().await; }',
  ],
  [
    'SC3',
    'main.rs',
    'async fn run_sessions() { let session_result = async { let _ = EstablishedOuterSession::establish(io); let established = match s.await_unconnected_io(&mf, &mut rx).await { Ok(v) => v }; let _ = s.await_unconnected_io(&mf, &mut rw).await; }; match session_result { _ => {} } }',
    'async fn run_sessions() { let session_result = async { let _ = EstablishedOuterSession::establish(io); let established = match s.await_unconnected_io(&mf, &mut rx).await { Ok(v) => v }; let _ = s.await_established_io(&mf, &established, None, &mut rw).await; }; match session_result { _ => {} } }',
  ],
  [
    'MG4',
    'session/nanocore_session.rs',
    'fn diag() { let _ = AttemptRuntime::spawn_epoch_blocking("session.reconnect_diag", move || {}); }',
    'fn diag() { enqueue_diagnostic_line("reconnect".into()); }',
  ],
  [
    'SC3',
    'workers/image_acquisition.rs',
    'struct Fetcher { sender: h2::client::SendRequest<Bytes> }',
    'struct Fetcher { sender: crate::session::SessionSender }',
  ],
  [
    'SC3',
    'workers/image_acquisition.rs',
    'async fn bypass(s: &SessionSender) { let _ = s.ready_for_request().await; }',
    'async fn ok(s: &SessionSender) { let _ = s.is_closed(); }',
  ],
  [
    'SC3',
    'epoch_runtime/route_projection.rs',
    'struct Target { sender: h2::client::SendRequest<Bytes> }',
    'struct Target { closed: Arc<AtomicBool> }',
  ],
  [
    'SC3',
    'exec_core/exec_ctx.rs',
    'fn close(&self, reason: String) { self.invalidated.swap(true, Ordering::SeqCst); self.notify.notify_waiters(); }',
    'fn close(&self, reason: String) { self.invalidated.swap(true, Ordering::SeqCst); let h = self.session_end_hook.borrow().clone(); if let Some(h) = h { h(); } self.notify.notify_waiters(); }',
  ],
  [
    'SC3',
    'main.rs',
    'pub(super) async fn run_readiness_write(&mut self) { let _ = receipts.record_readiness_async(1).await; }',
    'pub(super) async fn run_readiness_write(&mut self) { self.take_registered_readiness_write(); }',
  ],
  [
    'SC3',
    'workers/file_transfer.rs',
    'fn bypass(r: &OuterRouteProjection) { let _ = r.bind_transport(1, "http://a", flag, cancel, f); }',
    'fn ok(s: &SessionSender) { let _ = s.is_closed(); }',
  ],
  // R2-4 Clean Room 2 static rule red/green samples (supplementing sessionRuleSamples)
  [
    'SC3',
    'main.rs',
    'fn f() { let _ = pending.arm_readiness_write(&r); }',
    'fn f() { let _ = pending.readiness_sink(); }',
  ],
  [
    'SC3',
    'session/nanocore_session.rs',
    'fn bypass(l: &SessionLiveness) { let _ = try_publish(l, 1, 1); }',
    'mod session_publish_gate { fn ok(l: &SessionLiveness) { let _ = try_publish(l, 1, 1); } }',
  ],
  [
    'SC3',
    'session/nanocore_session.rs',
    'fn bypass() { let _ = VerifiedReadinessAck::from_204_eof(1); }',
    'mod readiness_ack { fn ok() { let _ = VerifiedReadinessAck::from_204_eof(1); } }',
  ],
];
const sampleApprovals = new Map([
  ['workers/tool.rs', new Set(['launch'])],
  ['exec_core/receipt_store.rs', new Set(['*'])],
]);
const rules = new Set();
let red = 0,
  green = 0;
for (const [rule, file, bad, good] of samples) {
  rules.add(rule);
  const wrong = check(file, bad, new Map(), sampleApprovals);
  const right = check(file, good, new Map(), sampleApprovals);
  if (wrong.some((f) => f.rule === rule)) red++;
  else throw new Error(`missed ${rule} in ${file}: ${bad}`);
  if (!right.length) green++;
  else throw new Error(`false positive in ${file}: ${JSON.stringify(right)}`);
}
for (const rule of ['MG1', 'MG2', 'MG3', 'MG4', 'SC3', 'SC4', 'SC6'])
  if (!rules.has(rule)) throw new Error(`no samples for ${rule}`);
// Check the live driver as well as the pure modules. Resolve local helpers and
// unique method names across files. For ambiguous method names, use the receiver
// type or the named ports on the session loop. Dynamic dispatch needs review.
function checkSessionLoop(sources, fixtures) {
  const functions = new Map();
  const fields = new Map();
  const deref = new Map();
  const destructors = new Map();
  const roots = [];
  for (const [file, source] of sources) {
    if (fixtures.has(file)) continue;
    const text = production(source);
    const aliases = imports(text);
    // Dropping a receiver also drops its queued values. Follow owned
    // elements through nested wrappers, including qualified channel types.
    const innerType = (value) => {
      const path = /^(?:\w+::)*(\w+)\s*(<)?/.exec(value.trim());
      if (!path) return;
      const type = (aliases.get(path[1]) ?? path[1]).split('::').at(-1);
      if (
        path[2] &&
        /^(?:Arc|Box|Option|Vec|VecDeque|Receiver|UnboundedReceiver|Queue)$/.test(type)
      )
        return innerType(value.trim().slice(path[0].length));
      return type;
    };
    for (const m of text.matchAll(/\b(?:struct|enum)\s+(\w+)(?:\s*<[^{};]*?>)?\s*\{/g)) {
      const begin = m.index + m[0].length - 1;
      const members = new Map();
      const body = text.slice(begin + 1, closing(text, begin));
      // Different variants may reuse a field name with different types.
      for (const field of body.matchAll(/\b(\w+)\s*:(?!:)\s*([^,{}]+)/g)) {
        const name = field[1];
        const type = innerType(field[2]);
        if (type) members.set(members.has(name) ? `${name}@${field.index}` : name, type);
      }
      if (m[0].startsWith('enum'))
        for (const variant of body.matchAll(/\b([A-Z]\w*)\s*\(([^()]*)\)/g))
          for (const [i, item] of variant[2].split(',').entries()) {
            const type = innerType(item);
            if (type) members.set(`${variant[1]}.${i}`, type);
          }
      fields.set(m[1], members);
    }
    for (const m of text.matchAll(/\bstruct\s+(\w+)\s*\(\s*([^,()]+),?\s*\)/g)) {
      const type = innerType(m[2]);
      if (type) fields.set(m[1], new Map([['0', type]]));
    }
    for (const m of text.matchAll(
      /\bimpl\s+(?:\w+::)*Deref\s+for\s+(\w+)\s*\{\s*type\s+Target\s*=\s*(\w+)/g
    ))
      deref.set(m[1], m[2]);
    const impls = [
      ...text.matchAll(
        /\bimpl(?:\s*<[^{};]*?>)?\s+((?:[\w:]+::)?Drop\s+for\s+)?(\w+)(?:\s*<[^{};]*?>)?\s*\{/g
      ),
    ].map((m) => ({
      type: m[2],
      drop: !!m[1],
      begin: m.index,
      end: closing(text, m.index + m[0].length - 1),
    }));
    for (const m of text.matchAll(/\bfn\s+(\w+)\b[^;{}]*\{/g)) {
      const start = m.index + m[0].length - 1;
      const impl = impls.find((i) => i.begin < start && start < i.end);
      const type = impl?.type;
      const name = m[1];
      const fn = {
        file,
        source,
        aliases,
        type,
        name,
        start,
        signature: m[0],
        body: text.slice(start, closing(text, start) + 1),
      };
      if (impl?.drop && name === 'drop') {
        destructors.set(type, fn);
        continue;
      }
      if (!functions.has(name)) functions.set(name, []);
      functions.get(name).push(fn);
      if (file === 'main.rs' && name === 'run_sessions') roots.unshift(fn);
      else if (file === 'main.rs' && type === 'SessionControlLoop') roots.push(fn);
    }
  }
  // The coordinator parameter lives until process shutdown only while main
  // runs the service once and run tail-calls run_sessions. Re-entry puts
  // Epoch cleanup on the path to the next service.
  const entryBody = (name) =>
    functions.get(name)?.find((f) => f.file === 'main.rs' && !f.type)?.body ?? '';
  const main = entryBody('main');
  const run = entryBody('run');
  const terminalEpoch =
    /\bblock_on\s*\(\s*run\s*\(\s*\)\s*\)/.test(main) &&
    !/\b(?:loop|while|for)\b/.test(main) &&
    main.match(/\brun\s*\(/g)?.length === 1 &&
    run.match(/\brun_sessions\s*\(/g)?.length === 1 &&
    /\brun_sessions\s*\([^()]*\)\s*\.await\s*}$/.test(run);
  const ports = {
    control: 'HostControl',
    attempt_runtime: 'AttemptRuntime',
    route_projection: 'OuterRouteProjection',
    vault: 'StandingResourceVault',
    cancel: 'AttemptCancelHandle',
    epoch_cancel: 'EpochCancelToken',
  };
  const findings = [];
  const seen = new Set();
  const queue = roots.map((fn) => [fn, []]);
  const dropped = new Set();
  function traceDrop(type, via) {
    if (dropped.has(type)) return;
    dropped.add(type);
    const destructor = destructors.get(type);
    if (destructor) queue.push([destructor, via]);
    // Prefer direct cleanup owners over a longer path through another variant.
    const members = [...(fields.get(type) ?? [])];
    members.sort((a, b) => Number(destructors.has(b[1])) - Number(destructors.has(a[1])));
    for (const [field, member] of members) traceDrop(member, [...via, `${type}.${field}`]);
  }
  // The session queue is dropped even on the final process exit.
  if (roots.length) traceDrop('SessionControlLoop', ['SessionControlLoop']);
  for (const [fn, callers] of queue) {
    if (seen.has(fn)) continue;
    seen.add(fn);
    const { file, source, aliases, start } = fn;
    let body = fn.body;
    // run_sessions opens the stores and constructs the session before dispatch begins.
    if (fn.name === 'run_sessions' && body.includes('SessionControlLoop::new(')) {
      const begin = body.indexOf('SessionControlLoop::new(');
      body = ' '.repeat(begin) + body.slice(begin);
    }
    // Only deferred work leaves the loop. Eager argument evaluation and the
    // synchronous admission code in AttemptRuntime::spawn remain in scope.
    const transfers = [];
    for (const m of body.matchAll(
      /\b(?:spawn(?:_blocking|_epoch_blocking|_epoch_standing_task|_epoch_thread|_sandbox_create|_commit_readiness|_handshake|_guarded_attempt_task)?|dispatch_release_blocking)\s*\(/g
    )) {
      const from = m.index + m[0].length;
      // An enclosing dispatch may already have hidden this nested callback.
      if (body[from - 1] !== '(') continue;
      const end = closing(body, from - 1);
      const callback = /(?:async\s+(?:move\s*)?(?=\{)|(?:move\s+)?\|[^|;{}]*\|\s*)/.exec(
        body.slice(from, end)
      );
      if (!callback) continue;
      const open = from + callback.index;
      if (/\bmove\b/.test(callback[0]))
        transfers.push({ at: m.index, task: body.slice(open, end) });
      body = body.slice(0, open) + ' '.repeat(end - open) + body.slice(end);
    }
    const types = new Map();
    const lineAt = (index) => source.slice(0, start + index).split('\n').length;
    const location = (line) => {
      const name = fn.name === 'drop' ? `${fn.type}::drop` : fn.name;
      return [...callers, `${name}@${file}:${line}`];
    };
    function owned(name, type, index) {
      if (!fields.has(type) && !destructors.has(type)) return;
      // Moving a guard into a worker transfers ownership. An earlier exit
      // still drops it on the loop.
      const beforeExit = (at) =>
        at >= index &&
        !/\b(?:if|match|return|break|continue|drop)\b|\?/.test(body.slice(Math.max(index, 0), at));
      for (const { at, task } of transfers) {
        if (!beforeExit(at)) continue;
        if (
          new RegExp(`(?<![\\w.])${name}\\b`).test(task) &&
          !new RegExp(`\\blet\\s+(?:mut\\s+)?${name}\\b`).test(task)
        )
          return;
      }
      traceDrop(type, location(lineAt(index)));
    }
    for (const m of fn.signature.matchAll(/\b(\w+)\s*:\s*(&\s*(?:mut\s+)?)?(?:\w+::)*(\w+)/g)) {
      const type = (aliases.get(m[3]) ?? m[3]).split('::').at(-1);
      types.set(m[1], type);
      if (
        terminalEpoch &&
        fn.name === 'run_sessions' &&
        type === 'EpochCoordinator' &&
        !new RegExp(`\\bdrop\\s*\\(\\s*${m[1]}\\b|\\b${m[1]}\\s*=(?!=)`).test(body)
      )
        continue;
      // Track parameters retained here. A by-value argument passed on to
      // a helper is checked in that helper, not at the forwarding site.
      if (
        !m[2] &&
        (fn.name === 'run_sessions' || !new RegExp(`\\b${m[1]}\\b(?!\\s*\\.)`).test(body))
      )
        owned(m[1], type, m.index - fn.signature.length + 1);
    }
    // An early return inside the drain loop drops any remaining actions.
    for (const m of fn.signature.matchAll(/\b(\w+)\s*:\s*Vec\s*<\s*(\w+)\s*>/g)) {
      const queue = new RegExp(
        `let\\s+mut\\s+(\\w+)\\s*=\\s*(?:\\w+::)*VecDeque::from\\(\\s*${m[1]}\\s*\\)`
      ).exec(body);
      if (!queue) continue;
      const drain = new RegExp(
        `while\\s+let\\s+Some\\([^)]+\\)\\s*=\\s*${queue[1]}\\.pop_front\\(\\)\\s*\\{`
      ).exec(body);
      if (!drain) continue;
      const open = drain.index + drain[0].length - 1;
      const exit = /\breturn\b/.exec(body.slice(open, closing(body, open)));
      if (exit) traceDrop(m[2], [...location(lineAt(open + exit.index)), `remaining ${queue[1]}`]);
    }
    for (const m of body.matchAll(
      /\blet\s+(?:mut\s+)?(\w+)(?:\s*:\s*(?:\w+::)*(\w+)\s*=|\s*=\s*(?:\w+::)*([A-Z]\w*)(?:::\w+\s*\(|\s*\{))/g
    )) {
      const type = (aliases.get(m[2] ?? m[3]) ?? m[2] ?? m[3]).split('::').at(-1);
      types.set(m[1], type);
      if (m[2] || /::new\s*\($/.test(m[0]) || (m[0].endsWith('{') && destructors.has(type)))
        owned(m[1], type, m.index);
    }
    // A worker builds the handshake result, but the loop owns it once received.
    // Infer the concrete type from an unambiguous method on the result binding.
    const received = new Map();
    for (const m of body.matchAll(
      /\blet\s+(?:mut\s+)?(\w+)\s*=\s*(?:match\s+)?\w+\s*\.\s*await_(?:io_result|unconnected_io|established_io)\s*\(/g
    ))
      received.set(m[1], m.index);
    for (const call of body.matchAll(/(\.\s*)?((?:\w+\s*::\s*)*\w+)\s*(?:\(|!\s*[({[])/g)) {
      const index = call.index;
      const access = call[1]
        ? /(?:(\b\w+)\s*\.\s*)?(\w+)\s*$/.exec(body.slice(0, index))
        : undefined;
      const receiver = access?.[2];
      const container = access?.[1] === 'self' ? fn.type : types.get(access?.[1]);
      const parts = call[2].replace(/\s/g, '').split('::');
      const path = [aliases.get(parts[0]) ?? parts[0], ...parts.slice(1)].join('::');
      const name = path.split('::').at(-1);
      if (/^spawn(?:_\w+)?$/.test(name)) {
        const prefix = body.slice(0, index);
        const discarded = /\b(?:drop\s*\(|let\s+_\s*=)\s*(?:[\w.]+\s*)?$/.test(prefix);
        const after = body.slice(closing(body, index + call[0].length - 1) + 1);
        if (discarded && !/^\s*\.\s*await\b/.test(after)) {
          const line = lineAt(index);
          findings.push({
            rule: 'MG4',
            file: `apps/nanohost/src/${file}`,
            line,
            scope: groupOf(file) === 'exec_core' ? 'l0-module' : 'legacy-module',
            message: `session loop discards ${path} handle via ${location(line).join(' -> ')}`,
          });
        }
      }
      if (!call[1] && name === 'drop') {
        const arg = /^\s*(\w+)(::new\s*\(|\s*\))/.exec(body.slice(index + call[0].length));
        if (arg)
          traceDrop(arg[2].startsWith('::') ? arg[1] : types.get(arg[1]), location(lineAt(index)));
        continue;
      }
      let owner =
        receiver === 'self' || parts[0] === 'Self'
          ? fn.type
          : call[1]
            ? ((access?.[1] ? fields.get(container)?.get(receiver) : types.get(receiver)) ??
              ports[receiver])
            : path.split('::').at(-2);
      // Resolve a tuple variant's payload in a direct match arm, for example
      // PendingSecretScrubInner::Standing(value) => value.scrub_now().
      if (!owner && receiver && name === 'scrub_now') {
        const arm = /(\w+)::(\w+)\s*\(\s*(\w+)\s*\)\s*=>\s*\3\s*$/.exec(body.slice(0, index));
        if (arm) owner = fields.get(arm[1])?.get(`${arm[2]}.0`);
      }
      // The coordinator is moved into run_sessions and never shared with a worker.
      if (
        name === 'lock' &&
        owner === 'SharedEpochCoordinator' &&
        file === 'main.rs' &&
        receiver === 'coordinator' &&
        ['run_sessions', 'run_object_exchange'].includes(fn.name) &&
        !/\bcoordinator\s*\.\s*clone\s*\(/.test(source)
      )
        continue;
      const forbidden =
        /^(?:(?:std|tokio)::)?(?:fs::|io::(?:stderr|stdout|stdin|Write::|Read::))/.test(path) ||
        /^(?:libc::(?:kill|waitpid|open|write|read|fsync)|(?:std::)?thread::(?:sleep|park|park_timeout)|(?:std::)?process::Command::new)$/.test(
          path
        ) ||
        /^(?:lock|try_lock|blocking_lock|blocking_read|blocking_write|blocking_recv|blocking_send|block_in_place|block_on|recv_timeout|park)$/.test(
          name
        ) ||
        /^(?:kill|kill_and_reap|wait_with_output|read_to_end|read_to_string|read_exact|write_all|write_fmt|sync_all|sync_data|eprint|eprintln|println|print|dbg)$/.test(
          name
        ) ||
        (call[1] && /^(?:write|read|try_read|try_write|flush)$/.test(name)) ||
        (call[1] &&
          name === 'join' &&
          /^\s*\)/.test(body.slice(index + call[0].length)) &&
          !(terminalEpoch && fn.type === 'EpochMemberMonitor' && fn.name === 'fence')) ||
        (call[1] &&
          /^(?:wait|recv)$/.test(name) &&
          /^\s*\)\s*(?:\?|;)/.test(body.slice(index + call[0].length))) ||
        ((name === 'writeln' || name === 'write') &&
          call[0].includes('!') &&
          types.get(/^\s*(\w+)/.exec(body.slice(index + call[0].length))?.[1]) !== 'String');
      const line = lineAt(index);
      const via = location(line);
      if (forbidden) {
        if (findings.at(-1)?.file === `apps/nanohost/src/${file}` && findings.at(-1)?.line === line)
          continue;
        findings.push({
          rule: 'MG4',
          file: `apps/nanohost/src/${file}`,
          line,
          scope: groupOf(file) === 'exec_core' ? 'l0-module' : 'legacy-module',
          message: `session loop calls ${path} via ${via.join(' -> ')}`,
        });
        continue;
      }
      const candidates = (functions.get(name) ?? []).filter((f) =>
        call[1] ? !!f.type : !f.type || !!owner
      );
      const exact = candidates.filter((f) =>
        owner
          ? f.type === owner || (call[1] && f.type === deref.get(owner))
          : !call[1] && f.file === file && !f.type
      );
      // Scrub buffers can carry standing material. If a loop or match binding
      // hides the receiver type, follow the locking implementation as well.
      if (call[1] && !owner && name === 'scrub_now' && candidates.length > 1)
        exact.push(...candidates.filter((f) => f.type === 'StandingSecret'));
      // Unqualified collection calls are not evidence of a same-named Host method.
      const ambiguous = call[1] && ['clear', 'remove', 'collect'].includes(name);
      const targets = exact.length
        ? exact
        : !ambiguous && candidates.length === 1 && (!owner || call[1] || !candidates[0].type)
          ? candidates
          : [];
      if (received.has(receiver) && targets.length === 1)
        owned(receiver, targets[0].type, received.get(receiver));
      // A discarded result is dropped here, including each element of a
      // returned action vector. A named result can instead go to a worker.
      if (
        targets.length === 1 &&
        /(?:\blet\s+_\s*=|\bdrop\s*\()\s*(?:\w+\s*\.\s*)*\w*\s*$/.test(body.slice(0, index))
      ) {
        const result = /->\s*(?:(?:Vec|Option|Box)\s*<\s*)*(?:\w+::)*(\w+)/.exec(
          targets[0].signature
        );
        if (result) traceDrop(result[1], [...via, `${name} result`]);
      }
      for (const target of targets) if (!seen.has(target)) queue.push([target, via]);
    }
  }
  return findings;
}

function inspectTree(sources) {
  const graph = new Map(groups.map((g) => [g, new Set()]));
  const units = new Map();
  const fixtures = moduleFiles(sources, units);
  const findings = checkSessionLoop(sources, fixtures);
  for (const [file, source] of sources) {
    if (!fixtures.has(file)) {
      findings.push(...check(file, source, graph));
      continue;
    }
    for (const m of mask(source).matchAll(/\binclude\s*!\s*\(/g)) {
      findings.push({
        rule: 'MG1',
        file: `apps/nanohost/src/${file}`,
        line: source.slice(0, m.index).split('\n').length,
        scope: 'legacy-module',
        message: 'register test sources with mod instead of include!',
      });
    }
  }
  const fixtureInventory = {};
  for (const [file, owner] of units) {
    if (!fixtures.has(file)) continue;
    const code = mask(sources.get(file));
    function issue(rule, i, message) {
      findings.push({
        rule,
        file: `apps/nanohost/src/${file}`,
        line: code.slice(0, i).split('\n').length,
        scope: 'legacy-module',
        message,
      });
    }
    unitImports(owner, code, (i, msg) => issue('MG1', i, msg));
    const fixture = file.endsWith('/fixtures.rs');
    const methods = [];
    for (const m of code.matchAll(/\bpub\s*\(\s*crate\s*\)\s*(?:async\s+)?(?:fn\s+(\w+))?/g)) {
      if (!fixture || !m[1]) issue('MG2', m.index, 'test export outside a fixture function');
      else methods.push(m[1]);
    }
    if (fixture) fixtureInventory[file] = methods.sort();
  }
  const fixtureCount = Object.values(fixtureInventory).flat().length;
  // Limit the initial migration to the public test functions present before S5.
  // Lower this ceiling when fixture functions leave the inventory.
  const fixtureLimit = 147;
  if (fixtureCount > fixtureLimit)
    findings.push({
      rule: 'MG2',
      file: 'apps/nanohost/src',
      line: 1,
      scope: 'legacy-module',
      message: `fixture inventory grew beyond ${fixtureLimit}`,
    });

  // Count re-exported names and callable methods on re-exported types once.
  const facade = new Set(),
    methods = new Set(),
    coreEntries = new Set();
  for (const group of groups) {
    const files =
      group === 'root'
        ? [...sources.keys()].filter((file) => groupOf(file) === 'root' && !fixtures.has(file))
        : [`${group}/mod.rs`];
    const mod = files.map((file) => production(sources.get(file) ?? '')).join('\n');
    const types = new Set();
    for (const statement of mod.matchAll(/\bpub\s*\(\s*crate\s*\)\s*use\s+[^;]+;/g)) {
      for (const [name, path] of imports(statement[0])) {
        const item = path.split('::').at(-1);
        types.add(item);
        facade.add(`${group}::${name}`);
      }
    }
    for (const [file, source] of sources) {
      if (groupOf(file) !== group || fixtures.has(file)) continue;
      const body = production(source);
      if (group === 'exec_core')
        for (const m of body.matchAll(/\bpub\s+(?:async\s+)?fn\s+(\w+)/g))
          if (types.has(m[1])) coreEntries.add(`${group}::${m[1]}`);
      for (const m of body.matchAll(/\bimpl(?:\s*<[^{};]*?>)?\s+(\w+)\b([^{};]*)\{/g)) {
        if (!types.has(m[1]) || /\bfor\b/.test(m[2])) continue;
        const start = m.index + m[0].length;
        const implBody = body.slice(start, closing(body, start - 1));
        for (const fn of implBody.matchAll(/\bpub\s+(?:(?:async|unsafe|const)\s+)*fn\s+(\w+)/g)) {
          const entry = [group, m[1], fn[1]].join('::');
          methods.add(entry);
          if (group === 'exec_core') coreEntries.add(entry);
        }
      }
    }
  }
  const facadeLimit = 162;
  if (facade.size > facadeLimit)
    findings.push({
      rule: 'MG2',
      file: 'apps/nanohost/src',
      line: 1,
      scope: 'legacy-module',
      message: `facade-pub-crate ${facade.size} exceeds ${facadeLimit}`,
    });
  return { graph, fixtureInventory, fixtureCount, facade, methods, coreEntries, findings };
}

// These rules depend on the module graph, so single-file examples cannot cover them.
function checkTreePair(rule, bad, good, verify) {
  const wrong = inspectTree(new Map(Object.entries(bad)));
  const right = inspectTree(new Map(Object.entries(good)));
  if (!wrong.findings.some((f) => f.rule === rule) || right.findings.length || !verify(right))
    throw new Error(`module tree sample failed for ${rule}`);
  red++;
  green++;
}
const registered = { 'main.rs': '#[cfg(test)] mod boundary_tests;' };
checkTreePair(
  'MG1',
  {
    ...registered,
    'boundary_tests/mod.rs': 'include!("case_tests.rs");',
    'boundary_tests/case_tests.rs': 'fn f() {}',
  },
  {
    ...registered,
    'boundary_tests/mod.rs': '#[path="case_tests.rs"] mod case_tests;',
    'boundary_tests/case_tests.rs': 'fn f(){crate::boundary_tests::help();}',
  },
  () => true
);
const owner = { 'main.rs': 'mod workers;', 'workers/mod.rs': 'mod owner;' };
checkTreePair(
  'MG2',
  { ...owner, 'workers/owner.rs': '#[cfg(test)] pub(crate) fn example() {}' },
  {
    ...owner,
    'workers/owner.rs': '#[cfg(test)] mod fixtures;',
    'workers/owner/fixtures.rs': 'impl super::Owner { pub(crate) fn example() {} }',
  },
  (r) => r.fixtureCount === 1 && r.fixtureInventory['workers/owner/fixtures.rs'][0] === 'example'
);
function facadeExample(count) {
  const names = Array.from({ length: count }, (_, i) => `Item${i}`);
  return {
    'main.rs': 'mod workers;',
    'workers/mod.rs': `mod owner; pub(crate) use owner::{${names.join(',')}};`,
    'workers/owner.rs': `${names.map((name) => `pub struct ${name};`).join('\n')} impl Item0 { pub fn observe(&self) {} }`,
  };
}
checkTreePair(
  'MG2',
  facadeExample(163),
  facadeExample(162),
  (r) => r.facade.size === 162 && r.methods.size === 1
);
// Exercise the whole call chain. A worker may perform the same operation that
// its caller cannot perform on the session loop.
function loopPair(redLoop, greenLoop, helpers = {}) {
  const tree = (body) => ({ 'main.rs': body, ...helpers });
  checkTreePair('MG4', tree(redLoop), tree(greenLoop), () => true);
}
loopPair(
  'impl SessionControlLoop { fn handle_tick(&self) { self.vault.sync_health_flags(); } }',
  'impl SessionControlLoop { fn handle_tick(&self) { self.health.load(Ordering::Acquire); } }',
  {
    'epoch_runtime/standing_vault.rs':
      'impl StandingResourceVault { fn sync_health_flags(&self) { self.inner.lock(); } }',
  }
);
loopPair(
  'async fn run_sessions() { route_projection.bind().await; }',
  'async fn run_sessions() { spawn_epoch_standing_task("bind", async move { route_projection.bind().await; }); }',
  {
    'epoch_runtime/route_projection.rs':
      'impl OuterRouteProjection { async fn bind(&self) { self.target.write().await; } }',
  }
);
loopPair(
  'impl SessionControlLoop { fn apply(&self) { self.attempt_runtime.spawn(move || {}); } }',
  'impl SessionControlLoop { fn apply(&self) { self.active.load(Ordering::Acquire); } }',
  {
    'exec_core/attempt_runtime.rs':
      'impl AttemptRuntime { fn spawn(&self, task: Task) { self.active.lock(); } }',
  }
);
loopPair(
  'async fn run_sessions() { control.step(); }',
  'async fn run_sessions() { tx.try_send(event); }',
  {
    'exec_core/host_control.rs': 'impl HostControl { fn step(&self) { self.cancel.cancel(); } }',
    'exec_core/exec_ctx.rs':
      'impl AttemptCancelHandle { fn cancel(&self) { self.stop_children(); } fn stop_children(&self) { self.pids.lock(); } }',
  }
);
for (const operation of [
  'writeln!(std::io::stderr().lock(), "error");',
  'log.write_all(bytes);',
  'std::fs::read(path);',
  'std::thread::park();',
  'rx.blocking_recv();',
  'unsafe { libc::kill(pid, signal); }',
]) {
  loopPair(
    `impl SessionControlLoop { fn dispatch(&self) { on_result(); } } fn on_result() { ${operation} }`,
    `impl SessionControlLoop { fn dispatch(&self) { spawn_epoch_blocking("worker", move || { ${operation} }); } }`
  );
}
loopPair(
  'use std::fs as disk; async fn run_sessions() { disk::metadata(path); }',
  'use std::fs as disk; async fn run_sessions() { let _ = "disk::metadata(path)"; }'
);
loopPair(
  'impl SessionControlLoop { fn dispatch(&self) { spawn_epoch_blocking(read_label(), move || {}); } } fn read_label() { log.lock(); }',
  'impl SessionControlLoop { fn dispatch(&self) { spawn_epoch_blocking("log", move || log.lock()); } }'
);
loopPair(
  'async fn run_sessions() { observe().await; } async fn observe() { shared.lock().await; }',
  'async fn run_sessions() { await_unconnected_io().await; } async fn observe() { shared.lock().await; }'
);
loopPair(
  'impl SessionControlLoop { fn tick(&self) { self.review(); } fn review(&self) { out.write_all(bytes); } }',
  'impl SessionControlLoop { fn tick(&self) { let mut out = String::new(); write!(out, "status"); } }'
);
loopPair(
  'impl SessionControlLoop { fn dispatch(&self) { logger.lock(); spawn_epoch_blocking("a", move || {}); } }',
  'impl SessionControlLoop { fn dispatch(&self) { spawn_epoch_standing_task("a", async move { spawn_epoch_blocking("b", move || logger.lock()); }); } }'
);

// The worker creates the session. Its lifetime guard ends on the loop.
const receiveSession =
  'let mut next = match driver.await_unconnected_io(rx).await { Ok(v) => v, Err(_) => return }; next.wait_closed().await;';
loopPair(
  `async fn run_sessions() { ${receiveSession} }`,
  `async fn run_sessions() { tokio::spawn(async move { ${receiveSession} }); }`,
  {
    'session/session.rs':
      'struct Session { lifetime: Option<crate::observe::Lifetime> } impl Session { async fn wait_closed(&mut self) {} }',
    'observe/state.rs':
      'struct Lifetime { state: Arc<State> } impl Drop for Lifetime { fn drop(&mut self) { self.state.clear(); } } impl State { fn clear(&self) { self.current.lock(); } }',
  }
);
const cleanup = {
  'observe/cleanup.rs':
    'impl Drop for Guard { fn drop(&mut self) { std::fs::remove_file(path); } }',
};
loopPair('fn run_sessions(value: Guard) {}', 'fn run_sessions(value: &Guard) {}', cleanup);
loopPair(
  'fn run_sessions() { let guard = Guard::new(); if end { return; } tokio::spawn(async move { guard.finish(); }); }',
  'fn run_sessions() { let guard = Guard::new(); tokio::spawn(async move { guard.finish(); }); }',
  cleanup
);
loopPair(
  'fn run_sessions() { drop(Guard::new()); }',
  'fn run_sessions() { spawn_epoch_blocking("end", move || drop(Guard::new())); }',
  cleanup
);
// Both the action and its last shared slot can run cleanup.
for (const end of [
  'impl Drop for Buffer { fn drop(&mut self) { self.slot.clear(); } } impl Slot { fn clear(&self) { self.bytes.try_lock(); } }',
  'impl Drop for Slot { fn drop(&mut self) { self.bytes.lock(); } }',
]) {
  loopPair(
    'fn run_sessions() { let _ = driver.control.step(event); }',
    'fn run_sessions() { let pending = driver.control.step(event); spawn_epoch_blocking("end", move || drop(pending)); }',
    {
      'exec_core/actions.rs':
        'impl HostControl { fn step(&mut self, event: Event) -> Vec<Action> { todo!() } } enum Action { Cleanup { buffers: Vec<Buffer> } }',
      'exec_core/storage.rs':
        'struct Buffer { slot: Handle } struct Handle(Arc<Slot>); impl std::ops::Deref for Handle { type Target = Slot; } ' +
        end,
    }
  );
}
const drainActions =
  'impl SessionControlLoop { fn apply(&self, items: Vec<Guard>) { let mut queue = VecDeque::from(items); while let Some(item) = queue.pop_front() { spawn_epoch_blocking("end", move || drop(item));';
loopPair(`${drainActions} if stopped { return; } } } }`, `${drainActions} } } }`, cleanup);
// The names overlap. Only the accepted slot takes a lock to scrub.
loopPair(
  'impl SessionControlLoop { fn retire(&self, entry: ProviderMaterialEntry, queued: Proposal) { queued.secret.scrub_now(); entry.secret.scrub_now(); } }',
  'impl SessionControlLoop { fn retire(&self, entry: ProviderMaterialEntry, queued: Proposal) { queued.secret.scrub_now(); spawn_epoch_blocking("scrub", move || entry.secret.scrub_now()); } }',
  {
    'exec_core/host_control.rs':
      'struct ProviderMaterialEntry { secret: StandingSecret } struct Proposal { secret: DeferredSecret }',
    'exec_core/staging.rs':
      'impl DeferredSecret { fn scrub_now(self) { drop(self); } } ' +
      'impl StandingSecret { fn scrub_now(self) { self.slot.scrub_blocking(); } } ' +
      'impl SecretSlot { fn scrub_blocking(&self) { self.bytes.lock(); } }',
  }
);
const queuedDrop =
  'fn main() { runtime.block_on(run()); } async fn run() { run_sessions(epoch).await } ' +
  'async fn run_sessions(epoch: EpochCoordinator) {} ' +
  'struct SessionControlLoop { owner_rx: tokio::sync::mpsc::UnboundedReceiver<Message> } ' +
  'enum Message { Publish { proposal: Proposal } } ';
for (const variant of [
  'New(Box<Payload>)',
  'New { material: Payload }, Other { material: usize }',
]) {
  const queued = `${queuedDrop}enum Proposal { ${variant} } struct Payload(Arc<Guard>);`;
  loopPair(
    `${queued}impl Drop for Guard { fn drop(&mut self) { self.bytes.try_lock(); } }`,
    `${queued}impl Drop for Guard { fn drop(&mut self) { self.bytes.get_mut(); } }`
  );
}
loopPair(
  'impl SessionControlLoop { fn cleanup(&self) { drop(AttemptRuntime::spawn_epoch_blocking("end", move || release())); } }',
  'impl SessionControlLoop { async fn cleanup(&self) { let _ = AttemptRuntime::spawn_epoch_blocking("end", move || release()).await; } }'
);
loopPair(
  'fn run_sessions() { let _ = tokio::spawn(async move { release().await; }); }',
  'fn run_sessions() { self.cleanup_tasks.spawn(async move { release().await; }); }'
);
const epochService =
  'async fn run() { run_sessions(epoch).await } async fn run_sessions(epoch: EpochCoordinator) {} impl Drop for EpochCoordinator { fn drop(&mut self) { self.worker.join(); } }';
loopPair(
  `fn main() { loop { runtime.block_on(run()); } } ${epochService}`,
  `fn main() { runtime.block_on(run()); } ${epochService}`
);

const sampleTotal = red;
const sources = new Map();
walk(srcDir, sources);
const { graph, fixtureInventory, fixtureCount, facade, methods, coreEntries, findings } =
  inspectTree(sources);
const edges = Object.fromEntries([...graph].map(([g, targets]) => [g, [...targets].sort()]));
const byRule = {};
const byScope = { 'l0-module': 0, 'legacy-module': 0 };
for (const f of findings) {
  byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  byScope[f.scope] = (byScope[f.scope] ?? 0) + 1;
}

const report = {
  graph: edges,
  fixtureInventory,
  fixtureCount,
  facadeCount: facade.size,
  facadeMethods: methods.size,
  execCoreEntries: coreEntries.size,
  samples: { rules: rules.size, total: sampleTotal, red, green },
  mode: strict ? 'strict' : 'warn-only',
  ok: strict ? findings.length === 0 : true,
  totalFindings: findings.length,
  byScope,
  byRule,
  l0Violations: findings.filter((f) => f.scope === 'l0-module'),
  legacyViolationCount: byScope['legacy-module'],
};

if (jsonOutput) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const status = report.mode === 'strict' ? (findings.length > 0 ? 'FAIL' : 'PASS') : 'WARN';
  console.log(
    `[check-host-exec:${status}] mode=${report.mode} rules=${rules.size} red=${red}/${sampleTotal} green=${green}/${sampleTotal} total=${report.totalFindings} l0-module=${byScope['l0-module']} legacy-module=${byScope['legacy-module']} byRule=${JSON.stringify(byRule)}`
  );
  for (const [group, deps] of Object.entries(edges))
    console.log(`  ${group} -> ${deps.join(', ') || '-'}`);
  console.log(
    `  facade-pub-crate=${facade.size} facade-methods=${methods.size} exec-core-executable=${coreEntries.size} fixtures=${fixtureCount}`
  );
  for (const [file, names] of Object.entries(fixtureInventory))
    console.log(`  ${file} ${names.join(', ')}`);
  const toPrint = strict ? findings : report.l0Violations;
  for (const f of toPrint) {
    console.log(`  [${f.rule}] ${f.file}:${f.line} ${f.message}`);
  }
}

if (strict && findings.length > 0) {
  process.exit(1);
}
