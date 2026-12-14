#!/usr/bin/env node
/**
 * NanoHost execution boundaries SC1–SC8 (D10). Rust visibility owns capability
 * construction. Check production spellings and imports, without expanding macros.
 * Strict mode also fails if either side of a rule's self-check changes verdict.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const rootIndex = args.indexOf('--root');
const repoRoot = rootIndex === -1 ? defaultRoot : resolve(args[rootIndex + 1]);
const strict = args.includes('--strict');
const jsonOutput = args.includes('--json');

const srcDir = join(repoRoot, 'apps', 'nanohost', 'src');

/** Collect all `.rs` files under `apps/nanohost/src/`, skipping `*_tests.rs` fixtures. */
function listProductionRustFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...listProductionRustFiles(full));
    } else if (
      entry.endsWith('.rs') &&
      !entry.endsWith('_tests.rs') &&
      entry !== 'witness_harness.rs' &&
      entry !== 'session_test_peer.rs' &&
      entry !== 'test_points.rs'
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

// Preserve offsets for diagnostics. Quoted braces and comment text must not
// truncate an inline test or hide production code after it.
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
    const item = declaration.test(text.slice(start)) ? /[;{]/g : /[;{},]/g;
    item.lastIndex = start;
    const boundary = item.exec(text);
    if (!boundary || boundary[0] === '}') continue;
    const end = 1 + (boundary[0] !== '{' ? boundary.index : closing(text, boundary.index));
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
function imports(text) {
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

const core = new Set([
  'host_control.rs',
  'kernel.rs',
  'capabilities.rs',
  'attempt_runtime.rs',
  'exec_ctx.rs',
  'guarded_mutation.rs',
  'receipt_store.rs',
  'staging.rs',
]);

function check(pathname, source) {
  const file = pathname.replace(/^exec_core\//, '');
  const findings = [];
  const text = production(source);
  const aliases = imports(text);
  const base = file.split('/').at(-1);
  const kernel = pathname === 'exec_core/kernel.rs';
  const owner = base === 'host_control.rs' || kernel;
  const runtime = base === 'attempt_runtime.rs';
  const epoch = base === 'epoch_coordinator.rs';
  const context = base === 'exec_ctx.rs';
  const receipt = base === 'guarded_mutation.rs' || base === 'receipt_store.rs';
  const staging = base === 'staging.rs';
  function flag(rule, index, message) {
    findings.push({
      rule,
      file: `apps/nanohost/src/${pathname}`,
      line: text.slice(0, index).split('\n').length,
      scope: core.has(base) ? 'l0-module' : 'legacy-module',
      message,
    });
  }
  function reject(rule, pattern, message) {
    for (const m of text.matchAll(pattern)) flag(rule, m.index, message);
  }

  if (owner) {
    reject('SC1', /\basync\s+fn\b|\.\s*await\b/g, 'async work in pure control');
  }
  if (base === 'host_control.rs') {
    for (const m of text.matchAll(/\bstruct\s+HostControl\s*\{/g)) {
      const start = m.index + m[0].length;
      const fields = text.slice(start, closing(text, start - 1));
      for (const f of fields.matchAll(
        /\bpub\b(?:\s*\([^)]*\))?\s*(?:kernel|targets|sandbox_state|provider_material|epoch_health|secret_registry)\s*:/g
      ))
        flag('SC5', start + f.index, 'public HostControl authority field');
    }
    const resolverMod = /\bmod\s+target_table\s*\{/.exec(text);
    const resolverStart = resolverMod ? resolverMod.index : -1;
    const resolverEnd = resolverMod
      ? closing(text, resolverMod.index + resolverMod[0].length - 1)
      : -1;
    for (const m of text.matchAll(/\.\s*(?:sandbox_state|provider_material|attempt_targets)\b/g)) {
      if (!(resolverStart >= 0 && m.index > resolverStart && m.index < resolverEnd)) {
        flag('SC5', m.index, 'direct target-map access outside target_table resolver');
      }
    }
  }
  // SC5. Check each owner method or message independently. A sandbox ID can
  // corroborate an attempt target, but cannot select one on its own.
  function checkTargetArgs(name, index, fields) {
    // Before Stop admission this one parameter is a kernel object ID.
    if (name === 'admit_settled_stop_replay') fields = fields.replace(/\bid\s*:\s*&str\b/, '');
    const sandbox =
      /\b\w*(?:sandbox_id|sbx_id)\s*:|\bSandboxId\b|\b_*(?:id|sid|sandbox|sbx|target|target_id)\s*:\s*(?:&\s*(?:'\w+\s+)?)?(?:str|String)\b/;
    if (!sandbox.test(fields)) return;
    const keys =
      /(?:^|,)\s*(?:mut\s+)?\w+\s*:\s*(?:&\s*(?:'\w+\s+)?)?(?:\w+\s*::\s*)*(\w+)\s*(?=,|$)/g;
    for (const k of fields.matchAll(keys)) {
      if ((aliases.get(k[1]) ?? k[1]).split('::').at(-1) === 'AttemptKey') return;
    }
    flag('SC5', index, `${name} accepts a sandbox ID without an AttemptKey`);
  }
  const ownerApi = /\b(?:HostControl|OwnerControlBridge|TargetTable|SessionControlLoop)\b/;
  const ownerBlocks = [];
  for (const m of text.matchAll(/\bimpl\b[^;{}]*\{/g)) {
    if (!ownerApi.test(m[0])) continue;
    const open = m.index + m[0].length - 1;
    ownerBlocks.push([open, closing(text, open)]);
  }
  for (const fn of text.matchAll(/\bfn\s+(\w+)\s*(?:<[^;{}]*?>\s*)?\(/g)) {
    const open = fn.index + fn[0].length - 1;
    const args = text.slice(open + 1, closing(text, open));
    if (
      ownerApi.test(args) ||
      ownerBlocks.some(([a, b]) => a < fn.index && fn.index < b) ||
      ((base === 'host_control.rs' || base === 'sandbox_worker.rs') &&
        /\b\w*(?:sandbox_id|sbx_id)\s*:/.test(args))
    ) {
      checkTargetArgs(fn[1], fn.index, args);
    }
  }
  for (const m of text.matchAll(/\benum\s+OwnerControlMsg\s*\{/g)) {
    const start = m.index + m[0].length;
    const body = text.slice(start, closing(text, start - 1));
    for (const v of body.matchAll(/\b(\w+)\s*\{([^{}]*)\}/g)) {
      checkTargetArgs(v[1], start + v.index, v[2]);
    }
  }
  reject('SC2', /\bstruct\s+AttemptId\s*\(\s*pub\b/g, 'public AttemptId constructor');
  if (pathname !== 'exec_core/capabilities.rs')
    reject('SC2', /\bstruct\s+AttemptId\b/g, 'AttemptId belongs to exec_core/capabilities');
  // SC2. Keep the joined exit private even before a caller uses a new constructor.
  const isNotice = (name) =>
    (aliases.get(name) ?? name)?.split('::').at(-1) === 'AttemptExitNotice';
  for (const m of text.matchAll(/\btype\s+(\w+)\s*=\s*(?:\w+\s*::\s*)*(\w+)\s*;/g)) {
    if (isNotice(m[2])) aliases.set(m[1], 'AttemptExitNotice');
  }
  for (const m of text.matchAll(/\bstruct\s+AttemptExitNotice\s*\{/g)) {
    const start = m.index + m[0].length;
    const fields = text.slice(start, closing(text, start - 1));
    if (!runtime || !/(?:^|,)\s*(?:pub\s*\(\s*self\s*\)\s*)?\w+\s*:(?!:)/.test(fields))
      flag('SC2', m.index, 'AttemptExitNotice needs a private field in attempt_runtime');
  }
  const noticeImpls = [];
  for (const m of text.matchAll(/\bimpl\s+(?:\w+\s*::\s*)*(\w+)\s*\{/g)) {
    if (!isNotice(m[1])) continue;
    const open = m.index + m[0].length - 1;
    noticeImpls.push([open, closing(text, open)]);
  }
  // Trait constructors are callable without an explicit pub on the method.
  for (const m of text.matchAll(
    /\bimpl\b[^;{}]*?\b(?:From|TryFrom|Default|FromStr)\b[^;{}]*?\bfor\s+(?:\w+\s*::\s*)*(\w+)\s*\{/g
  )) {
    if (isNotice(m[1])) flag('SC2', m.index, 'public AttemptExitNotice trait constructor');
  }
  const publicFn =
    /\bpub\b(?!\s*\(\s*self\s*\))(?:\s*\([^)]*\))?\s+(?:(?:async|const|unsafe)\s+)*fn\s+\w+\s*(?:<[^;{}]*?>\s*)?\(/g;
  for (const fn of text.matchAll(publicFn)) {
    const inNotice = noticeImpls.some(([a, b]) => a < fn.index && fn.index < b);
    if (!runtime && !inNotice) continue;
    const end = closing(text, fn.index + fn[0].length - 1);
    // Check the constructed type. A channel can carry notices between modules.
    const result =
      /^\s*->\s*(?:(?:\w+\s*::\s*)*(?:Box|Result|Option)\s*<\s*)*(?:\w+\s*::\s*)*(\w+)/.exec(
        text.slice(end + 1)
      )?.[1];
    if (isNotice(result) || (inNotice && result === 'Self'))
      flag('SC2', fn.index, 'public AttemptExitNotice constructor');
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

  function inside(index, allowed) {
    const before = text.slice(0, index);
    const fn = [...before.matchAll(/\bfn\s+(\w+)\b/g)].at(-1);
    if (!fn || !allowed.includes(fn[1])) return false;
    const start = before.indexOf('{', fn.index);
    return start >= 0 && closing(text, start) >= index;
  }
  // SC2 follows the two dispatch points. A fact message shares step() with
  // AttemptExited, so checking the enclosing function alone is insufficient.
  const dispatch = [];
  const control = base === 'host_control.rs';
  const inArm = (i, event) =>
    dispatch.some(([kind, start, end]) => kind === event && start < i && i < end);
  const eventEnum = kernel && /\benum\s+KernelEvent\s*\{/.exec(text);
  const enumEnd = eventEnum && closing(text, eventEnum.index + eventEnum[0].length - 1);
  function checkExitPath(i, name, path, before, after, call) {
    if (
      !runtime &&
      name === 'AttemptExitNotice' &&
      /^\s*\{/.test(after) &&
      !/(?:\b(?:impl|struct|for)|->)\s*$/.test(before)
    ) {
      const close = closing(text, text.indexOf('{', i));
      if (!/^\s*=(?!=)/.test(text.slice(close + 1)))
        flag('SC2', i, 'AttemptExitNotice literal outside attempt_runtime');
    }
    if (!runtime && call && /(?:^|::)AttemptExitNotice(?:::\w+)?$/.test(path))
      flag('SC2', i, 'AttemptExitNotice constructor outside attempt_runtime');
    const event =
      /^(?:AttemptRunning|AttemptExited|SpawnFailed|ExecutorRunning|ExecutorFinished)$/.test(name);
    if (event && /^\s*[{(]/.test(after) && !/\bstruct\s*$/.test(before)) {
      const openIdx = text.indexOf(after.trimStart()[0], i);
      const close = closing(text, openIdx);
      const following = text.slice(close + 1);
      const arm = /^\s*=>\s*/.exec(following);
      if (arm && !/\|\s*$/.test(before)) {
        const start = close + 1 + arm[0].length;
        let end = start;
        // A match arm is a block or one expression, possibly a multi-line call.
        for (; end < text.length && !',}'.includes(text[end]); end++) {
          if ('({['.includes(text[end])) {
            end = closing(text, end);
            if (text[start] === '{') break;
          }
        }
        dispatch.push([name, start - 1, end]);
      }
      if (
        (eventEnum && i > eventEnum.index && i < enumEnd) ||
        /^\s*(?:=>|\||if\b|=)/.test(following)
      )
        return;
      if (name === 'AttemptExited' && control && inArm(i, 'AttemptRunning'))
        flag('SC2', i, 'running facts cannot supply an exit');
      if (!name.startsWith('Executor')) return;
      // Failed admission or spawn has no physical worker to join.
      const neverStarted =
        name === 'ExecutorFinished' &&
        control &&
        (inArm(i, 'SpawnFailed') ||
          inside(i, ['translate_kernel_actions', 'handle_spawn_failure'])) &&
        /\boutcome\s*:\s*ExecutorOutcome\s*::\s*Failed\b/.test(text.slice(i, close));
      if (!neverStarted && !(control && inArm(i, 'AttemptExited')))
        flag('SC2', i, 'executor transition outside joined exit');
    }
    if (call && control && name === 'exited' && inArm(i, 'AttemptRunning'))
      flag('SC2', i, 'running facts cannot supply an exit');
    if (call && /^(?:handle_executor_running|handle_executor_finished)$/.test(name)) {
      const dispatchEvent =
        name === 'handle_executor_running' ? 'ExecutorRunning' : 'ExecutorFinished';
      if (!kernel || !inArm(i, dispatchEvent))
        flag('SC2', i, 'executor handler outside exit dispatch');
    }
    const release = call && name === 'release_transient_pools';
    const running =
      /(?:^|::)ObjectPhaseState::Running$/.test(path) && /\.phase\s*=\s*$/.test(before);
    if (!release && !running) return;
    const handlers = ['handle_executor_running'];
    if (release) handlers.push('handle_executor_finished');
    if (
      !(
        kernel &&
        (inside(i, handlers) ||
          inArm(i, 'ExecutorRunning') ||
          (release && inArm(i, 'ExecutorFinished')))
      ) &&
      !(control && inArm(i, 'AttemptExited'))
    )
      flag('SC2', i, 'T08 or transient claim release outside exit dispatch');
  }
  let reviewTick = false;
  const paths = /\b[a-zA-Z_]\w*(?:\s*::\s*[a-zA-Z_]\w*)*/g;
  for (const m of text.matchAll(paths)) {
    const i = m.index;
    const raw = m[0].replace(/\s+/g, '');
    const first = raw.split('::', 1)[0];
    const path = (aliases.get(first) ?? first) + raw.slice(first.length);
    const name = path.split('::').at(-1);
    const after = text.slice(i + m[0].length, i + m[0].length + 256);
    const before = text.slice(Math.max(i - 150, 0), i);
    const call = /^\s*(?:::\s*<[^;()]*>)?\s*\(/.test(after) && !/\bfn\s*$/.test(before);
    const method = /\.\s*$/.test(before);
    // Rust permits a visible function to travel as a value. Check its
    // original name at imports and references, even without a call.
    if (
      !receipt &&
      /^(?:write_(?:settled|admitted)_async|guarded_write_\w+|write_admitted_if_permitted)$/.test(
        name
      )
    ) {
      flag('SC4', i, 'receipt writer reference outside receipt owner');
    }
    if (
      !staging &&
      !call &&
      /^with_unsealed_(?:bytes|utf8)$/.test(name) &&
      !/\bfn\s*$/.test(before)
    ) {
      flag('SC6', i, 'unsealed callback reference outside staging');
    }
    if (
      !runtime &&
      !call &&
      (/(?:^|::)(?:spawn_blocking|block_in_place)$/.test(path) ||
        /(?:^|::)(?:tokio(?:::task)?|thread)::spawn$/.test(path))
    ) {
      flag('SC2', i, 'task or thread reference outside attempt_runtime');
    }
    if (
      !context &&
      !call &&
      /(?:^|::)tokio::time::(?:timeout|timeout_at|sleep|sleep_until|interval)$/.test(path)
    ) {
      flag('SC3', i, 'timer reference outside exec_ctx');
    }
    const spawner =
      call &&
      (/^(?:spawn_blocking|block_in_place)$/.test(name) ||
        /(?:^|::)(?:tokio(?:::task)?|thread)::spawn$/.test(path) ||
        (name === 'spawn' && !method && !path.includes('::')));
    if (
      owner &&
      (spawner ||
        /^(?:(?:std|tokio)::(?:fs|process|net|io)|reqwest)(?:::|$)/.test(path) ||
        /(?:^|::)(?:Mutex|RwLock|JoinHandle|Command)$/.test(path) ||
        (call && /^(?:join|lock|spawn|sleep)$/.test(name)))
    ) {
      flag('SC1', i, 'I/O, lock or task operation in pure control');
    }
    if (!runtime && spawner) flag('SC2', i, 'task or thread outside attempt_runtime');
    checkExitPath(i, name, path, before, after, call);
    if (call && !context && /^(?:timeout|timeout_at|sleep|sleep_until|interval)$/.test(name)) {
      if (
        !reviewTick &&
        file === 'main.rs' &&
        path === 'tokio::time::interval' &&
        /\breview_tick\s*=\s*$/.test(before)
      )
        reviewTick = true;
      else flag('SC3', i, 'timer outside exec_ctx');
    }
    if (!receipt && call && /(?:^|::)(?:OpenOptions::new|fs::write)$/.test(path)) {
      const end = text.indexOf(';', i);
      const statement = text.slice(i, end < 0 ? text.length : end);
      if (
        /receipt/i.test(statement) ||
        /["'][^"'\n]*receipt/i.test(source.slice(i, i + statement.length))
      )
        flag('SC4', i, 'direct receipt file write');
    }
    // Synchronous receipt writes are fixture setup only, even in the two receipt modules.
    if (/^(?:write_admitted|write_settled)$/.test(name) && (call || /\bfn\s*$/.test(before)))
      flag('SC4', i, 'test-only receipt write in production');
    if (
      !receipt &&
      call &&
      (/^(?:admit|settle|admit_create|admit_stop|settle_create|settle_stop|admit_if_permitted)$/.test(
        name
      ) ||
        /(?:^|::)MutationDisposition::/.test(path))
    ) {
      flag('SC4', i, 'unguarded receipt or disposition');
    }
    if (!receipt && /(?:^|::)MutationDisposition$/.test(path) && /^\s*\{/.test(after))
      flag('SC4', i, 'direct mutation disposition');
    if (
      !kernel &&
      name === 'DEADLINE_SANDBOX_RELEASE_MS' &&
      !/\bconst\s*$/.test(before) &&
      !/\buse\s+[^;]*$/.test(before)
    ) {
      flag('SC5', i, 'release deadline belongs to exec_core/kernel');
    }
    if (/(?:^|::)tokio::process::Command\b/.test(path)) {
      flag('SC7', i, 'tokio::process::Command bypasses ExecCtx::spawn_pgid');
    }
    const daemon =
      epoch &&
      call &&
      (name === 'spawn' || name === 'new') &&
      inside(i, ['generate_gateway_auth', 'gateway_cert_command', 'spawn_member']);
    if (!context && !daemon && call) {
      const thread =
        method &&
        name === 'spawn' &&
        /(?:Builder\s*::\s*new\s*\([^;]*|\b(?:scope|jobs|exchanges)\s*\.\s*)$/.test(before);
      if (thread && !runtime) flag('SC2', i, 'thread or task outside attempt_runtime');
      if (
        /(?:^|::)Command::new$/.test(path) ||
        (name === 'spawn' && method && !thread && !/\battempt_runtime\s*\.\s*$/.test(before))
      ) {
        flag('SC7', i, 'unmanaged child outside ExecCtx');
      }
    }
    if (
      call &&
      /(?:^|::)EpochCancelToken::(?:new|default)$/.test(path) &&
      !(epoch && inside(i, ['start', 'start_with_namespaces']))
    ) {
      flag('SC8', i, 'independent Epoch cancellation source');
    }
  }
  return findings;
}

// Exercise each forbidden feature in isolation. Another finding cannot make a
// missing rule look red. The corresponding permitted sample must be clean.
const samples = [
  [
    'SC4',
    'worker.rs',
    'fn work() { let finish = ReceiptStoreAccess::write_settled_async; finish(store, key, payload); }',
    'exec_core/guarded_mutation.rs',
    'fn issue() { let finish = ReceiptStoreAccess::write_settled_async; }',
  ],
  [
    'SC4',
    'worker.rs',
    'use crate::exec_core::receipt_store::{guarded_write_admitted as put};',
    'exec_core/receipt_store.rs',
    'fn issue() { let put = Self::guarded_write_admitted; }',
  ],
  [
    'SC6',
    'worker.rs',
    'fn work() { view.with_unsealed_utf8(|s| String::from(s)); }',
    'worker.rs',
    'fn work() { view.with_unsealed_utf8(|s| s.is_empty()); }',
  ],
  [
    'SC6',
    'worker.rs',
    'use std::vec::Vec as Owned; fn work() { view.with_unsealed_bytes(|b| Owned::from(b)); }',
    'worker.rs',
    'fn work() { view.with_unsealed_bytes(|b| usize::from(b[0])); }',
  ],
  [
    'SC6',
    'worker.rs',
    'fn work() { let extract = RevocableView::with_unsealed_bytes; }',
    'exec_core/staging.rs',
    'fn work() { let extract = RevocableView::with_unsealed_bytes; }',
  ],
  [
    'SC2',
    'worker.rs',
    'use tokio::task::{spawn_blocking as queue}; fn work() { let schedule = queue; }',
    'exec_core/attempt_runtime.rs',
    'fn start() { let schedule = tokio::task::spawn_blocking; }',
  ],
  [
    'SC3',
    'worker.rs',
    'use tokio::time as clock; fn work() { let delay = clock::sleep; }',
    'exec_core/exec_ctx.rs',
    'fn work() { let delay = tokio::time::sleep; }',
  ],
  [
    'SC1',
    'exec_core/kernel.rs',
    'async fn decide() {}',
    'session/kernel.rs',
    'async fn observe() {}',
  ],
  [
    'SC2',
    'session/capabilities.rs',
    'struct AttemptId(u64);',
    'exec_core/capabilities.rs',
    'pub(crate) struct AttemptId(u64);',
  ],
  [
    'SC2',
    'exec_core/capabilities.rs',
    'pub(crate) struct AttemptId(pub(crate) u64);',
    'exec_core/capabilities.rs',
    'impl AttemptId { fn as_u64(&self) -> u64 { self.0 } }',
  ],
  [
    'SC1',
    'host_control.rs',
    'use std::sync::{RwLock as Lock}; fn step() { Lock::new(1); }',
    'host_control.rs',
    'fn step() { let _ = "async fn read() {}"; }',
  ],
  [
    'SC2',
    'worker.rs',
    'use tokio::task as t; fn work() { t::block_in_place\n(|| work()); }',
    'attempt_runtime.rs',
    'fn start() { tokio::spawn(work()); }',
  ],
  // an_external_notice_cannot_complete_a_live_create
  [
    'SC2',
    'main.rs',
    'fn finish() { send(crate::attempt_runtime::AttemptExitNotice { key, outcome, returns, residue, proof }); }',
    'main.rs',
    'fn apply(notice: AttemptExitNotice) { send(notice); }',
  ],
  [
    'SC2',
    'worker.rs',
    'use crate::attempt_runtime::{AttemptExitNotice as Exit}; fn finish() { Exit::from_result(result); }',
    'attempt_runtime.rs',
    'fn finish() { send(AttemptExitNotice::new(result)); }',
  ],
  [
    'SC2',
    'attempt_runtime.rs',
    'impl AttemptExitNotice { pub(crate) fn from_result(result: Outcome) -> Self { todo!() } }',
    'attempt_runtime.rs',
    'impl AttemptExitNotice { fn new() -> Self { todo!() } #[cfg(test)] pub(crate) fn for_unit_test() -> Self { Self::new() } }',
  ],
  [
    'SC2',
    'attempt_runtime.rs',
    'pub(crate) struct AttemptExitNotice { pub key: AttemptKey, pub(crate) outcome: Outcome }',
    'attempt_runtime.rs',
    'pub(crate) struct AttemptExitNotice { pub key: AttemptKey, _sealed: () }',
  ],
  [
    'SC2',
    'attempt_runtime.rs',
    'impl From<Outcome> for AttemptExitNotice { fn from(result: Outcome) -> Self { todo!() } }',
    'attempt_runtime.rs',
    'pub(crate) fn channel() -> Receiver<AttemptExitNotice> { todo!() }',
  ],
  [
    'SC2',
    'host_control.rs',
    'fn step() { match e { ControlEvent::AttemptExited {..} => {}, ControlEvent::AttemptRunning {..} => { send(KernelEvent::ExecutorRunning {}); } } }',
    'host_control.rs',
    'fn step() { match e { ControlEvent::AttemptRunning {..} => { attach(); }, ControlEvent::AttemptExited {..} => { send(KernelEvent::ExecutorRunning {}); } } }',
  ],
  [
    'SC2',
    'exec_core/kernel.rs',
    'fn forget_object() { self.release_transient_pools\n(id); }',
    'exec_core/kernel.rs',
    'fn handle_executor_finished() { self.release_transient_pools(id); }',
  ],
  [
    'SC2',
    'exec_core/kernel.rs',
    'fn decide() { match e { KernelEvent::Progress {..} => { self.handle_executor_running(id); } } }',
    'exec_core/kernel.rs',
    'fn decide() { match e { KernelEvent::ExecutorRunning {..} => { self.handle_executor_running(id); } } } fn handle_executor_running() { self.release_transient_pools(id); }',
  ],
  [
    'SC2',
    'exec_core/kernel.rs',
    'fn attach() { obj.phase = ObjectPhaseState::Running { facts }; }',
    'worker.rs',
    'fn mark_running() { send(OwnerControlMsg::MarkRunning {}); send(ControlEvent::AttemptRunning {}); }',
  ],
  [
    'SC2',
    'host_control.rs',
    'fn step() { match e { ControlEvent::AttemptRunning {..} => self.exited(key), } }',
    'host_control.rs',
    'use KernelEvent::ExecutorRunning as T; fn step() { match e { ControlEvent::AttemptExited {..} => self.kernel.decide(T { id, attempt, facts }, now), } }',
  ],
  [
    'SC3',
    'worker.rs',
    'use tokio::time::{sleep as wait}; fn work() { wait\n(delay); }',
    'main.rs',
    'fn run() { let review_tick = tokio::time::interval(period); }',
  ],
  [
    'SC3',
    'worker.rs',
    'fn work() { client\n.timeout(limit); }',
    'worker.rs',
    'fn work() { ctx.check(); }',
  ],
  [
    'SC3',
    'worker.rs',
    'fn work() { timeout(limit, call()); }',
    'exec_ctx.rs',
    'fn delay() { sleep(limit); }',
  ],
  [
    'SC4',
    'worker.rs',
    'use std::fs::write as put; fn work() { put(receipt_path, bytes); }',
    'worker.rs',
    'fn work() { std::fs::write(output, bytes); }',
  ],
  [
    'SC4',
    'worker.rs',
    'fn work() { store.\nwrite_admitted\n(key); }',
    'guarded_mutation.rs',
    'async fn issue() { store.\nwrite_admitted_async\n(ctx, key).await; }',
  ],
  // generic_admit_cannot_write_without_a_permit
  [
    'SC4',
    'guarded_mutation.rs',
    'fn issue() { s.shared_receipts.write_admitted(&key); }',
    'guarded_mutation.rs',
    '#[cfg(test)] fn seed() { s.shared_receipts.write_admitted(&key); }',
  ],
  [
    'SC4',
    'receipt_store.rs',
    'fn write_settled(&self, key: &ReceiptKey, value: Settlement) {}',
    'receipt_store.rs',
    '#[cfg(test)] fn write_settled(&self, key: &ReceiptKey, value: Settlement) {}',
  ],
  [
    'SC4',
    'worker.rs',
    'use receipt_store::guarded_write_settled as commit; fn work() { commit(item); }',
    'receipt_store.rs',
    'fn commit() { store.guarded_write_settled(item); }',
  ],
  [
    'SC4',
    'worker.rs',
    'async fn work() { store.write_admitted_async(ctx, key).await; }',
    'guarded_mutation.rs',
    'async fn issue() { store.write_admitted_async(ctx, key).await; }',
  ],
  [
    'SC4',
    'worker.rs',
    'async fn work() { store.write_settled_async(key, payload).await; }',
    'guarded_mutation.rs',
    'async fn settle() { store.write_settled_async(key, payload).await; }',
  ],
  [
    'SC5',
    'host_control.rs',
    'struct HostControl { pub(crate)\nsecret_registry: Registry }',
    'host_control.rs',
    'struct HostControl { secret_registry: Registry }',
  ],
  [
    'SC5',
    'host_control.rs',
    'fn stop() { now.saturating_add(DEADLINE_SANDBOX_RELEASE_MS); }',
    'exec_core/kernel.rs',
    'fn stop() { now.saturating_add(DEADLINE_SANDBOX_RELEASE_MS); }',
  ],
  [
    'SC5',
    'host_control.rs',
    'fn lookup(&self, id: &str) { self.sandbox_state.get(id); }',
    'host_control.rs',
    'mod target_table { fn resolve(&self, id: &str) { self.sandbox_state.get(id); } }',
  ],
  // owner_message_cannot_rewrite_original_request_by_id
  [
    'SC5',
    'sandbox_worker.rs',
    'impl OwnerControlBridge { async fn set_sandbox_create_request(&self,\n sandbox_id: String, create_request_id: String, ctx: &ExecCtx) {} }',
    'sandbox_worker.rs',
    'impl OwnerControlBridge { async fn set_sandbox_create_request(&self, key: AttemptKey, create_request_id: String, ctx: &ExecCtx) {} }',
  ],
  // stop_cannot_clear_another_targets_provider_record
  [
    'SC5',
    'sandbox_worker.rs',
    'impl OwnerControlBridge { async fn clear_static_providers(&self, sandbox_id: String, ctx: &ExecCtx) {} }',
    'sandbox_worker.rs',
    'impl OwnerControlBridge { async fn clear_static_providers(&self, key: AttemptKey, ctx: &ExecCtx) {} }',
  ],
  [
    'SC5',
    'sandbox_worker.rs',
    'enum OwnerControlMsg { Publish { key: AttemptKey }, ClearStaticProviders { sandbox_id: String } }',
    'sandbox_worker.rs',
    'enum OwnerControlMsg { Publish { key: AttemptKey }, ClearStaticProviders { key: AttemptKey } }',
  ],
  [
    'SC5',
    'host_control.rs',
    'impl HostControl { fn lend(&self, id: &str) -> Vec<Binding> { todo!() } }',
    'host_control.rs',
    'impl HostControl { fn lend(&self, key: &AttemptKey) -> Vec<Binding> { todo!() } }',
  ],
  [
    'SC5',
    'host_control.rs',
    'impl TargetTable { fn attach(&mut self, key: Option<AttemptKey>, sandbox_id: &str) {} }',
    'host_control.rs',
    'impl TargetTable { fn attach(&mut self, key: &AttemptKey, sandbox_id: &str) {} }',
  ],
  [
    'SC6',
    'worker.rs',
    'fn work() { send(OwnerControlMsg::RegisterSecret {}); }',
    'staging.rs',
    'fn register() { let buf = SecretBuf::new(data); }',
  ],
  [
    'SC6',
    'worker.rs',
    'fn work() { SecretBuf::new(view.with_unsealed_bytes(|b| b.to_vec())); }',
    'worker.rs',
    'fn work() { view.zero_now(); }',
  ],
  [
    'SC6',
    'worker.rs',
    'fn work() { view.with_unsealed_utf8(|s| s.to_owned()); }',
    'worker.rs',
    'fn work() { view.with_unsealed_utf8(|s| s.len()); }',
  ],
  [
    'SC7',
    'worker.rs',
    'fn work() { process.spawn(); }',
    'exec_ctx.rs',
    'fn spawn_pgid() { command.spawn(); }',
  ],
  [
    'SC7',
    'worker.rs',
    'use std::process::Command as Cmd; fn run() { Cmd::new(tool); }',
    'epoch_coordinator.rs',
    'fn spawn_member() { command.spawn(); }',
  ],
  [
    'SC7',
    'exec_ctx.rs',
    'fn meta() { tokio::process::Command::new("docker"); }',
    'exec_ctx.rs',
    'fn spawn_pgid() { std::process::Command::new("docker"); }',
  ],
  [
    'SC8',
    'epoch_coordinator.rs',
    'fn acquire_image() { EpochCancelToken::new(); }',
    'epoch_coordinator.rs',
    'fn start() { EpochCancelToken::new(); }',
  ],
  [
    'SC8',
    'worker.rs',
    '#[cfg(test)] mod t { fn helper() {} } fn run() { EpochCancelToken::new(); }',
    'worker.rs',
    '#[cfg(test)] fn helper() { EpochCancelToken::new(); }',
  ],
];

const findings = [];
let red = 0;
let green = 0;
const rules = new Set();
for (const [rule, badFile, bad, goodFile, good] of samples) {
  rules.add(rule);
  if (check(badFile, bad).some((f) => f.rule === rule)) red++;
  else
    findings.push({
      rule,
      scope: 'l0-module',
      file: badFile,
      line: 1,
      message: 'red sample escaped',
    });
  if (!check(goodFile, good).length) green++;
  else
    findings.push({
      rule,
      scope: 'l0-module',
      file: goodFile,
      line: 1,
      message: 'green sample rejected',
    });
}
if (Array.from({ length: 8 }, (_, i) => `SC${i + 1}`).some((rule) => !rules.has(rule)))
  throw new Error('missing SC1–SC8 samples');
for (const file of listProductionRustFiles(srcDir)) {
  findings.push(...check(relative(srcDir, file), readFileSync(file, 'utf8')));
}
const byRule = {};
const byScope = { 'l0-module': 0, 'legacy-module': 0 };
for (const f of findings) {
  byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  byScope[f.scope] = (byScope[f.scope] ?? 0) + 1;
}

const report = {
  samples: { rules: rules.size, total: samples.length, red, green },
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
    `[check-host-exec:${status}] mode=${report.mode} rules=${rules.size} red=${red}/${samples.length} green=${green}/${samples.length} total=${report.totalFindings} l0-module=${byScope['l0-module']} legacy-module=${byScope['legacy-module']} byRule=${JSON.stringify(byRule)}`
  );
  const toPrint = strict ? findings : report.l0Violations;
  for (const f of toPrint) {
    console.log(`  [${f.rule}] ${f.file}:${f.line} ${f.message}`);
  }
}

if (strict && findings.length > 0) {
  process.exit(1);
}
