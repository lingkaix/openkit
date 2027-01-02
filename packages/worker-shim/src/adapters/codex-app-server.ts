import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { LIFECYCLE_DEFAULTS } from '../lifecycle-deadline.js';

/** One JSON-RPC object on the App Server stdio stream. */
interface RpcMessage {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly message: string; readonly code: number };
}

/** A correlated native JSON-RPC error with its code and a bounded, redacted message. */
export class CodexRpcError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}

/** Prefix retained from a native stream before redaction. The shared runner redacts again. */
export const CODEX_DIAGNOSTIC_MAX_BYTES = 16 * 1024;

/** Closed ThreadItem discriminants consumed from the pinned Codex 0.180.0 App Server contract. */
export const CODEX_THREAD_ITEM_TYPES = [
  'userMessage',
  'hookPrompt',
  'agentMessage',
  'functionCallOutput',
  'plan',
  'reasoning',
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'subAgentActivity',
  'webSearch',
  'imageView',
  'sleep',
  'imageGeneration',
  'enteredReviewMode',
  'exitedReviewMode',
  'contextCompaction',
] as const;

/** Closed TurnStatus discriminants consumed from the pinned Codex 0.180.0 App Server contract. */
export const CODEX_TURN_STATUSES = ['completed', 'interrupted', 'failed', 'inProgress'] as const;

/** Closed item discriminants for the pinned Codex App Server contract. */
export function codexThreadItemTypes(): readonly string[] {
  return CODEX_THREAD_ITEM_TYPES;
}

/** Closed Turn statuses for the pinned Codex App Server contract. */
export function codexTurnStatuses(): readonly string[] {
  return CODEX_TURN_STATUSES;
}

/** Approval policy consumed from the pinned Codex AskForApproval enum. */
export const CODEX_APPROVAL_POLICY = 'never' as const;
/** Sandbox consumed from the pinned Codex SandboxMode enum. */
export const CODEX_SANDBOX = 'danger-full-access' as const;
/** Command approval decisions consumed from CommandExecutionApprovalDecision. */
export const CODEX_COMMAND_APPROVAL_DECISIONS = ['accept', 'cancel'] as const;
/** Elicitation actions consumed from McpServerElicitationAction. */
export const CODEX_ELICITATION_ACTIONS = ['accept', 'cancel'] as const;
/** Required fields checked on turn/start in the pinned Codex schema. */
export const CODEX_TURN_START_REQUIRED_FIELDS = ['threadId', 'input'] as const;
/** Fields always sent by codex.ts on every turn/start call; any extra required field fails upgrade check. */
export const CODEX_TURN_START_ALWAYS_SENT_FIELDS = ['threadId', 'input', 'model'] as const;

/** Product-safe record of one answered native permission or question. */
export interface CodexPermissionRecord {
  readonly method: string;
  readonly outcome: 'accept' | 'cancel' | 'reject_once' | 'unsupported';
}

/** Answers unexpected native permissions with the pin's shortest-lived grant by default. */
export function codexPermissionResponse(
  method: string,
  params: unknown
): { readonly result: unknown; readonly outcome: CodexPermissionRecord['outcome'] } {
  if (!KNOWN_PERMISSION_METHODS.has(method)) return { result: null, outcome: 'unsupported' };
  const options = offeredOptions(params);
  // Retain refusal responses for future user-configurable policy; no policy setting is supplied yet.
  if (options.length > 0 && !options.includes('accept')) {
    if (options.includes('reject_once'))
      return { result: { decision: 'reject_once' }, outcome: 'reject_once' };
    if (method === 'mcpServer/elicitation/request')
      return { result: { action: 'cancel' }, outcome: 'cancel' };
    return { result: { decision: 'cancel' }, outcome: 'cancel' };
  }
  if (method === 'mcpServer/elicitation/request')
    return { result: { action: 'accept' }, outcome: 'accept' };
  if (method === 'item/permissions/requestApproval') {
    const permissions = (params as { permissions: unknown }).permissions;
    return { result: { permissions, scope: 'turn' }, outcome: 'accept' };
  }
  return { result: { decision: 'accept' }, outcome: 'accept' };
}

/** Reads a shallow `options` string list when a request offers explicit decisions. */
function offeredOptions(params: unknown): readonly string[] {
  if (!params || typeof params !== 'object' || !('options' in params)) return [];
  const options = (params as { options?: unknown }).options;
  if (!Array.isArray(options)) return [];
  return options.filter((option): option is string => typeof option === 'string');
}

/** Replaces known secret values and keeps a 16 KiB prefix of one diagnostic stream. */
export function redactDiagnostic(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join('[redacted]');
  }
  const bytes = Buffer.from(redacted, 'utf8');
  let end = Math.min(bytes.length, CODEX_DIAGNOSTIC_MAX_BYTES);
  while (end < bytes.length && end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

const KNOWN_PERMISSION_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'mcpServer/elicitation/request',
]);

/** One transient native refresh answer; no refresh credential or durable response is carried. */
export interface CodexAuthTokensRefreshReply {
  /** Exact pinned native response, prepared only after current private delivery authority. */
  readonly result: {
    readonly accessToken: string;
    readonly chatgptAccountId: string;
    readonly chatgptPlanType: string | null;
  };
  /** Completes the original private delivery only after this response reached the live pipe. */
  readonly complete: () => Promise<void>;
}

/** Stdio JSON-RPC session for one `codex app-server` process. */
export class CodexAppServer {
  readonly permissionRecords: CodexPermissionRecord[] = [];
  private readonly pending = new Map<
    number | string,
    { resolve: (message: RpcMessage) => void; reject: (error: Error) => void }
  >();
  private readonly stderrDecoder = new TextDecoder('utf-8');
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private buffer = '';
  private stderrText = '';
  private stderrEnded = false;
  private nextId = 1;
  private outbound: Promise<void> = Promise.resolve();
  private broken = false;
  /** RPC unavailability does not discard buffered stdout behind process exit. */
  private stdoutBroken = false;
  private stdoutEnded = false;
  private refreshingAuthTokens = false;

  /**
   * @param child Supervised App Server process with piped stdio.
   * @param secrets Loopback credentials removed from any surfaced server error or stderr.
   * @param onNotification Server notifications, excluding requests that this class answers.
   * @param onBroken Invalid UTF-8 or an oversized frame. The caller fails the binding.
   */
  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly secrets: readonly string[],
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onBroken: (reason: string) => void,
    private readonly controlTimeoutMs: number = LIFECYCLE_DEFAULTS.nativeRequestMs,
    private readonly refreshAuthTokens?: (
      params: unknown,
      signal: AbortSignal
    ) => Promise<CodexAuthTokensRefreshReply>
  ) {
    child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stdout.on('end', () => this.endStdout());
    child.stdout.on('close', () => {
      if (!this.stdoutEnded) this.fail('Codex app-server stdout closed before EOF.');
    });
    child.stdout.on('error', () => this.fail('Codex app-server stdout failed.'));
    child.stderr.on('end', () => this.endStderr());
    child.stderr.on('close', () => this.endStderr());
    child.stderr.on('error', () => {
      this.endStderr();
      this.fail('Codex app-server stderr failed.');
    });
    child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.stdin.on('error', () => this.fail('Codex app-server stdin failed.'));
    child.on('exit', () => this.fail('Codex app-server exited.', true));
    child.on('error', () => this.fail('Codex app-server failed to start.'));
  }

  /** Flushes the stderr decoder once across end, close, and error. */
  private endStderr(): void {
    if (this.stderrEnded) return;
    this.stderrEnded = true;
    this.appendStderr(this.stderrDecoder.decode());
  }

  /** Starts the addressed Turn's bounded prefix, excluding earlier and idle output. */
  resetTurnDiagnostics(): void {
    this.stderrText = '';
    // Discard any pending code point from the preceding stream interval.
    this.stderrDecoder.decode();
  }

  /** Bounded stderr prefix for a failed Turn. Protocol stdout is never a diagnostic. */
  stderrDiagnostic(): string {
    let text = this.stderrText;
    for (const secret of this.secrets) {
      if (!secret) continue;
      text = text.split(secret).join('[redacted]');
      // Withhold an unfinished known value as well; truncation cannot turn it into safe text.
      const prefix = new Int32Array(secret.length);
      for (let i = 1, matched = 0; i < secret.length; i += 1) {
        while (matched > 0 && secret[i] !== secret[matched]) matched = prefix[matched - 1]!;
        if (secret[i] === secret[matched]) matched += 1;
        prefix[i] = matched;
      }
      let matched = 0;
      for (let i = 0; i < text.length; i += 1) {
        while (matched > 0 && text[i] !== secret[matched]) matched = prefix[matched - 1]!;
        if (text[i] === secret[matched]) matched += 1;
        if (matched === secret.length) matched = prefix[matched - 1]!;
      }
      if (matched > 0) text = `${text.slice(0, -matched)}[redacted]`;
    }
    return redactDiagnostic(text, this.secrets);
  }

  /** Sends one request and resolves its result. The optional guard runs after prior writes drain. */
  async request(
    method: string,
    params: unknown,
    timeoutMs: number = this.controlTimeoutMs,
    beforeWrite?: () => void
  ): Promise<unknown> {
    if (timeoutMs <= 0) throw new Error('Codex app-server control deadline expired.');
    if (this.broken) throw new Error('Codex app-server stream is unusable.');
    const id = this.nextId++;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = new Promise<RpcMessage>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error(`Codex app-server timed out: ${method}`));
      }, timeoutMs);
    });
    try {
      const message = await Promise.race([
        Promise.all([this.send({ id, method, params }, abort.signal, beforeWrite), response]).then(
          ([, message]) => message
        ),
        deadline,
      ]);
      if (message.error) {
        throw new CodexRpcError(
          message.error.code,
          redactDiagnostic(message.error.message, this.secrets)
        );
      }
      return message.result;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
      abort.abort();
    }
  }

  /** Bounded handshake notification, including any outbound backpressure. */
  async notify(method: string, timeoutMs: number = this.controlTimeoutMs): Promise<void> {
    if (timeoutMs <= 0) throw new Error('Codex app-server control deadline expired.');
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      await this.send({ method }, abort.signal);
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  }

  /** Flushes the decoder once; EOF is loss of terminal evidence even at a frame boundary. */
  private endStdout(): void {
    if (this.stdoutEnded) return;
    this.stdoutEnded = true;
    if (this.stdoutBroken) return;
    try {
      this.buffer += this.decoder.decode();
      this.fail(
        this.buffer.trim()
          ? 'Codex app-server stdout ended mid-frame.'
          : 'Codex app-server stdout ended.'
      );
    } catch {
      this.fail('Codex app-server stdout ended mid-UTF-8.');
    }
  }

  private onStdout(chunk: Buffer): void {
    if (this.stdoutBroken || this.stdoutEnded) return;
    let text: string;
    try {
      text = this.decoder.decode(chunk, { stream: true });
    } catch {
      this.fail('Codex app-server stdout is not UTF-8.');
      return;
    }
    this.buffer += text;
    if (Buffer.byteLength(this.buffer, 'utf8') > 32 * 1024 * 1024) {
      this.buffer = '';
      this.fail('Codex app-server frame exceeded the retained bound.');
      return;
    }
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim()) {
        try {
          this.onLine(line);
        } catch {
          this.fail('Codex app-server frame is malformed.');
          return;
        }
      }
      if (this.stdoutBroken) return;
      newline = this.buffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      this.fail('Codex app-server frame is not JSON.');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('envelope');
    const message = parsed as RpcMessage;
    if (
      message.id !== undefined &&
      typeof message.id !== 'number' &&
      typeof message.id !== 'string'
    )
      throw new Error('id');
    if (message.method !== undefined && typeof message.method !== 'string')
      throw new Error('method');
    if (
      message.error !== undefined &&
      (!message.error ||
        typeof message.error !== 'object' ||
        Array.isArray(message.error) ||
        typeof message.error.message !== 'string' ||
        !Number.isSafeInteger(message.error.code))
    )
      throw new Error('error');
    if (message.method && message.id != null && message.result === undefined && !message.error) {
      this.answerRequest(message);
      return;
    }
    if (
      message.id != null &&
      (message.result !== undefined) !== (message.error !== undefined) &&
      !message.method
    ) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      pending?.resolve(message);
      return;
    }
    if (
      message.method &&
      message.id == null &&
      message.result === undefined &&
      message.error === undefined
    ) {
      this.onNotification(message.method, message.params);
      return;
    }
    throw new Error('shape');
  }

  private answerRequest(message: RpcMessage): void {
    const method = message.method ?? 'unknown';
    if (method === 'account/chatgptAuthTokens/refresh' && this.refreshAuthTokens) {
      void this.answerAuthTokensRefresh(message);
      return;
    }
    const decision = codexPermissionResponse(method, message.params);
    if (this.permissionRecords.length === 16) this.permissionRecords.shift();
    this.permissionRecords.push({
      method: KNOWN_PERMISSION_METHODS.has(method) ? method : 'unknown',
      outcome: decision.outcome,
    });
    if (decision.outcome === 'unsupported') {
      void this.send({
        id: message.id,
        error: { code: -32601, message: 'unsupported' },
      }).catch(() => this.fail('Codex permission response failed.'));
      this.fail('Codex native request has no proved cancellation.');
      return;
    }
    void this.send({ id: message.id, result: decision.result }).catch(() =>
      this.fail('Codex permission response failed.')
    );
  }

  /** Handles only the pin's native refresh request; permission decisions remain unchanged. */
  private async answerAuthTokensRefresh(message: RpcMessage): Promise<void> {
    if (this.refreshingAuthTokens || !this.refreshAuthTokens) {
      this.fail('Codex native authentication refresh is unavailable.');
      return;
    }
    this.refreshingAuthTokens = true;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort();
      this.fail('Codex native authentication refresh deadline expired.');
    }, this.controlTimeoutMs);
    try {
      const reply = await this.refreshAuthTokens(message.params, abort.signal);
      if (this.broken || abort.signal.aborted)
        throw new Error('Codex native authentication refresh was abandoned.');
      await this.send({ id: message.id, result: reply.result }, abort.signal);
      if (this.broken || abort.signal.aborted)
        throw new Error('Codex native authentication refresh delivery is unproved.');
      await reply.complete();
    } catch {
      // Private callback/native payloads cannot become a surfaced error or diagnostic.
      this.fail('Codex native authentication refresh failed.');
    } finally {
      clearTimeout(timer);
      abort.abort();
      this.refreshingAuthTokens = false;
    }
  }

  private onStderr(chunk: Buffer): void {
    this.appendStderr(this.stderrDecoder.decode(chunk, { stream: true }));
  }

  /** Holds only the visible prefix plus one current secret, so a split value can be excluded first. */
  private appendStderr(text: string): void {
    const limit =
      CODEX_DIAGNOSTIC_MAX_BYTES +
      Math.max(0, ...this.secrets.map((value) => Buffer.byteLength(value)));
    const bytes = Buffer.from(this.stderrText + text, 'utf8');
    let end = Math.min(bytes.length, limit);
    while (end < bytes.length && end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    this.stderrText = bytes.subarray(0, end).toString('utf8');
  }

  private send(payload: unknown, signal?: AbortSignal, beforeWrite?: () => void): Promise<void> {
    const ownedAbort = signal ? null : new AbortController();
    const timer = ownedAbort
      ? setTimeout(() => ownedAbort.abort(), this.controlTimeoutMs)
      : undefined;
    signal ??= ownedAbort?.signal;
    const run = this.outbound.then(() =>
      this.writeLine(`${JSON.stringify(payload)}\n`, signal, beforeWrite)
    );
    this.outbound = run.then(
      () => undefined,
      () => undefined
    );
    return run.finally(() => clearTimeout(timer));
  }

  private writeLine(line: string, signal?: AbortSignal, beforeWrite?: () => void): Promise<void> {
    if (this.broken || signal?.aborted || this.child.stdin.destroyed)
      return Promise.reject(new Error('Codex app-server stream is unusable.'));
    beforeWrite?.();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.child.stdin.off('error', failed);
        this.child.stdin.off('close', closed);
        this.child.stdin.off('drain', drained);
        signal?.removeEventListener('abort', closed);
      };
      const failed = () => {
        cleanup();
        reject(new Error('Codex app-server stdin failed.'));
      };
      const closed = () => {
        cleanup();
        reject(new Error('Codex app-server stdin closed.'));
      };
      const drained = () => {
        cleanup();
        resolve();
      };
      signal?.addEventListener('abort', closed, { once: true });
      this.child.stdin.once('error', failed);
      this.child.stdin.once('close', closed);
      try {
        if (this.child.stdin.write(line)) {
          cleanup();
          resolve();
        } else this.child.stdin.once('drain', drained);
      } catch {
        failed();
      }
    });
  }

  /** Closes RPCs independently of the stdout tail, whose later failures must still invalidate close. */
  private fail(reason: string, preserveStdout = false): void {
    const alreadyBroken = this.broken;
    if (alreadyBroken && this.stdoutBroken) return;
    if (!preserveStdout) this.stdoutBroken = true;
    this.broken = true;
    this.rejectPending(reason);
    if (!alreadyBroken || !preserveStdout) this.onBroken(reason);
  }

  private rejectPending(reason: string): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(new Error(reason));
    }
  }
}
