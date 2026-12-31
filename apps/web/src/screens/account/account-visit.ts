import { ApiCallError } from '@openkit/core-client';
import { clearAccountStorage } from './generation';

const SLOT = 'openkit-account';
const ATTEMPT_MS = 15_000;
const READ_MS = 10_000;
export const CHANGE_LIMIT_MS = ATTEMPT_MS + READ_MS;
type Attempt = { id: string; until: number; phase: 'change' | 'check' | 'offline' };
type Marker = { userId: string | null; pending?: Attempt };

/** This error is raised only before dispatch. */
export class RequestNotSentError extends ApiCallError {
  constructor() {
    super(412, 'Request not sent. Check which account is signed in and try again.');
  }
}

/** Only a local preflight refusal proves the request never left the browser. */
export function notSentMessage(error: unknown): string | undefined {
  return error instanceof RequestNotSentError ? error.message : undefined;
}

function read(): Marker {
  const raw = localStorage.getItem(SLOT);
  if (!raw) return { userId: null };
  const value = JSON.parse(raw) as Marker;
  const { userId, pending } = value;
  if (
    (userId !== null && typeof userId !== 'string') ||
    (pending &&
      (typeof pending.id !== 'string' ||
        !['change', 'check', 'offline'].includes(pending.phase) ||
        !Number.isFinite(pending.until) ||
        pending.until > Date.now() + ATTEMPT_MS))
  )
    throw new TypeError('Could not read the browser account.');
  return value;
}

// The empty store serializes just the synchronous marker update, including on HTTP.
// No network request or account record belongs to the IndexedDB transaction.
function update(signal: AbortSignal, change: (current: Marker) => Marker): Promise<Marker> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(SLOT, 1);
    let expired = false;
    const fail = () => {
      expired = true;
      reject(new TypeError('Could not update the browser account.'));
    };
    const timer = setTimeout(fail, 2000);
    open.onupgradeneeded = () => open.result.createObjectStore('turn');
    open.onerror = fail;
    open.onsuccess = () => {
      const db = open.result;
      if (expired) {
        db.close();
        return;
      }
      const transaction = db.transaction('turn', 'readwrite');
      db.close();
      transaction.onabort = fail;
      const lock = transaction.objectStore('turn').get(0);
      lock.onsuccess = () => {
        if (expired) return;
        clearTimeout(timer);
        try {
          signal.throwIfAborted();
          const current = read();
          const next = change(current);
          if (next !== current) {
            if (next.userId === null && !next.pending) localStorage.removeItem(SLOT);
            else localStorage.setItem(SLOT, JSON.stringify(next));
          }
          resolve(next);
        } catch {
          fail();
        }
      };
    };
  });
}

/** Only the tab settling the marker can clear the previous visit's shared slots. */
function settle(
  current: Marker,
  userId: string | null,
  source: 'admission' | 'page' | 'recovery'
): Marker {
  const firstAdmission = source === 'admission' && current.userId === null;
  if (source === 'page' || (!firstAdmission && current.userId !== userId)) clearAccountStorage();
  return { userId };
}

function attempt(phase: Attempt['phase']): Attempt {
  const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
  return { id, phase, until: Date.now() + (phase === 'change' ? ATTEMPT_MS : READ_MS) };
}

/** One browser-wide change at a time. Only its owner can publish a result. */
export class BrowserAccount {
  private readonly lifetime: AbortSignal;
  private confirmed: string | null;
  readonly initialPending: boolean;
  private active: Attempt | undefined;
  private wakeSignOut: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly observe: (pending: boolean, changed: boolean) => void;
  private readonly identify: (signal: AbortSignal) => Promise<string | null>;

  constructor(
    lifetime: AbortSignal,
    observe: BrowserAccount['observe'],
    identify: BrowserAccount['identify']
  ) {
    const { userId, pending } = read();
    this.lifetime = lifetime;
    this.confirmed = userId;
    this.initialPending = !!pending;
    this.observe = observe;
    this.identify = identify;
  }

  watch() {
    const storage = (event: StorageEvent) => {
      if (!event.key || event.key === SLOT) this.check();
    };
    window.addEventListener('storage', storage);
    window.addEventListener('online', this.retry);
    this.check();
    return () => {
      window.removeEventListener('storage', storage);
      window.removeEventListener('online', this.retry);
      clearTimeout(this.timer);
    };
  }

  retry = () => {
    const { pending } = read();
    if (pending?.phase === 'offline') void this.recover(pending).catch(() => this.check());
    else this.check();
  };

  check() {
    if (this.lifetime.aborted) return false;
    const { userId, pending } = read();
    clearTimeout(this.timer);
    if (pending) {
      this.timer = setTimeout(
        () => void this.recover(pending).catch(() => this.check()),
        Math.max(0, pending.until - Date.now())
      );
    }
    if (!pending || pending.phase === 'offline') this.wakeSignOut?.();
    const changed = !pending && this.confirmed !== userId;
    this.observe(!!pending, changed);
    return !pending && !changed;
  }

  /** Admission corrects a stale browser hint only if no other tab changed it meanwhile. */
  async confirm(userId: string | null) {
    if (this.confirmed === userId) return;
    const before = this.confirmed;
    const result = await update(this.lifetime, (current) =>
      current.pending || current.userId !== before ? current : settle(current, userId, 'admission')
    );
    if (!result.pending && result.userId === userId) this.confirmed = userId;
    if (!this.check()) throw new TypeError('Account changed.');
  }

  /** Only the cookie request may cross its own pending mark. */
  beforeSend(cookie: boolean, meta: boolean) {
    try {
      if (cookie || (meta && this.sending)) return this.signal();
      if (meta || this.check()) return;
    } catch {
      // The browser could not establish who owns this request.
    }
    throw new RequestNotSentError();
  }

  private signal() {
    const current = read().pending;
    if (!current || current.id !== this.active?.id || current.until <= Date.now())
      throw new RequestNotSentError();
    return AbortSignal.timeout(Math.max(0, current.until - Date.now()));
  }

  private async finish(owner: Attempt, result: (current: Marker) => Marker) {
    return update(this.lifetime, (current) =>
      current.pending?.id === owner.id ? result(current) : current
    );
  }

  private async recover(previous: Attempt) {
    const owner = attempt('check');
    const marker = await update(this.lifetime, (current) =>
      current.pending?.id === previous.id ? { userId: current.userId, pending: owner } : current
    );
    if (marker.pending?.id === owner.id) {
      try {
        const userId = await this.identify(AbortSignal.timeout(READ_MS));
        await this.finish(owner, (current) => settle(current, userId, 'recovery'));
      } catch {
        // Retry on reconnect or at the next deadline. Sign-out may now take its turn.
        await update(this.lifetime, (current) =>
          current.pending?.id === owner.id
            ? { userId: current.userId, pending: attempt('offline') }
            : current
        );
      }
    }
    this.check();
  }

  get sending() {
    return !!this.active;
  }

  private waitForResult(limit: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakeSignOut = undefined;
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, limit - Date.now()));
      this.wakeSignOut = done;
      this.check();
    });
  }

  async change(signOut: boolean, send: () => Promise<string | null>) {
    const limit = Date.now() + CHANGE_LIMIT_MS;
    let owner: Attempt;
    let previous: Marker | undefined;
    do {
      owner = attempt('change');
      await update(this.lifetime, (current) => {
        if (current.pending && !(signOut && current.pending.phase === 'offline')) return current;
        previous = current;
        return { userId: current.userId, pending: owner };
      }).catch(() => {
        throw new RequestNotSentError();
      });
      if (previous) break;
      if (!signOut) throw new RequestNotSentError();
      await this.waitForResult(limit);
    } while (Date.now() < limit);
    if (!previous) throw new RequestNotSentError();
    this.active = owner;
    this.check();
    let userId: string | null;
    try {
      userId = await send();
    } catch (error) {
      if (
        error instanceof ApiCallError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
      ) {
        // A refusal says nothing about an earlier attempt whose outcome is still unknown.
        const restore = previous;
        await this.finish(owner, () => restore);
        this.check();
        throw error;
      }
      await this.recover(owner).catch(() => this.check());
      throw new TypeError('Account change outcome unknown.');
    } finally {
      this.active = undefined;
    }
    // Core has already confirmed the change. If storage failed, the pending
    // mark will be reconciled by the next visit, never reported as unsent.
    await this.finish(owner, (current) => settle(current, userId, 'page')).catch(() =>
      this.check()
    );
    this.wakeSignOut?.();
  }
}
