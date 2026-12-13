import type { AccessDescriptor } from '@briq/public';
import { BriqApiError } from './errors.js';

export interface ExecutionOptions {
  /** A separate transport for execution origins. Never reuse a control transport's credentials. */
  fetch?: typeof fetch;
  /** Command admissions to reserve together, 1–16. Unused admissions expire. Default: 4,
   * or 1 with a custom control fetch. Opting in with a custom fetch requires its credential
   * and team context to remain fixed for this client. */
  maxCommands?: number;
  /**
   * Whether, and when, a briq's regional execution access is fetched. `central` (default): never;
   * every command goes through the API. The other modes opt in to commands sent directly to the
   * regional origin. `lazy`: a create asks for none, and the fetch starts, in the background, when
   * the briq's second command is sent. The first two commands go through the API, never wait for
   * it, and later ones go to the regional origin. `background`: the fetch starts as soon as the
   * briq runs, so a command sent a moment later may already use it. `inline` (deprecated, removed
   * in a later release): the create also answers with the access for the first command, which
   * adds its time to the create. Default from the `BRIQ_SDK_ACCESS` environment variable, else
   * `central`.
   */
  access?: AccessMode;
}

export type AccessMode = 'central' | 'lazy' | 'background' | 'inline';
const ACCESS_MODES: readonly string[] = ['central', 'lazy', 'background', 'inline'];
function modeFromEnv(): AccessMode {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.BRIQ_SDK_ACCESS;
  return value === 'lazy' || value === 'background' || value === 'inline' ? value : 'central';
}

/** Background `/access` calls in flight at once, across every router of the process. */
const MAX_BACKGROUND = 8;
const gate = { active: 0, waiters: [] as Array<() => void> };
async function acquire() {
  if (gate.active < MAX_BACKGROUND) {
    gate.active++;
    return;
  }
  await new Promise<void>((resolve) => gate.waiters.push(resolve));
}
function release() {
  const next = gate.waiters.shift();
  if (next) next();
  else gate.active--;
}
/** Asks the API for access; `signal` aborts the call when the briq is destroyed meanwhile. */
type DiscoverAccess = (maxCommands?: number, signal?: AbortSignal) => Promise<unknown>;

interface Fetch {
  cancelled: boolean;
  abort: AbortController;
}

/**
 * Discovery is repeated only when the API cannot have issued anything: a connection that was never
 * made, a 429, or the API's own 503 refusal. A lost answer (a reset, a read timeout, a 502 or 504
 * from the edge) is not repeated, since the API may have issued a grant for it. A retryable failure is tried again, at most `DISCOVERY_ATTEMPTS` times in all, after these
 * waits, or after the `Retry-After` it carries when that is longer and at most `RETRY_AFTER_CAP_MS`.
 * Slowness is never a reason to go through the API: discovery waits for its answer (the transport
 * ends a call that gets none), and a briq goes there only when regional access is not available.
 */
const DISCOVERY_ATTEMPTS = 3;
const DISCOVERY_BACKOFF_MS = [250, 1000];
const RETRY_AFTER_CAP_MS = 5000;
/** How long a briq with no regional route goes through the API without asking again. Its
 * placement does not change by itself; a briq that is moved or recreated has another id. */
const NO_ROUTE_COOLDOWN_MS = 10 * 60_000;
/** How long a briq whose regional access was refused, or stayed unreachable after the retries,
 * goes through the API without asking again: a few commands in a row do not each repeat the
 * retries. A transient failure that a retry got past sets nothing. */
const FALLBACK_COOLDOWN_MS = 5000;
/** The most briqs tracked at once in each of the pending, cached and cooldown tables. */
const MAX_TRACKED = 1024;

/** What undici reports when no connection was made, so nothing of the command was sent. */
const NEVER_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);
export const neverConnected = (error: unknown) => {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === 'string' && NEVER_CONNECTED.has(code);
};

/** The regional command was never dispatched, so it may go through the API: the origin could not be
 * connected to, or the gateway refused the grant (401, 403) before it called the authority.
 * Nothing else that goes wrong after `send` starts is ever this. */
export class RegionalNotReached extends Error {
  constructor() {
    super('the regional execution origin did not take the command; it was not dispatched');
  }
}

/** The wait before discovery attempt `attempt + 1`, or undefined when the failure is not retried. */
function retryDelay(error: unknown, attempt: number): number | undefined {
  if (attempt >= DISCOVERY_ATTEMPTS) return undefined;
  let after: number | undefined;
  if (error instanceof BriqApiError) {
    if (error.status !== 429 && error.status !== 503) return undefined;
    after = error.retryAfterSeconds === undefined ? undefined : error.retryAfterSeconds * 1000;
  } else if (!neverConnected(error)) return undefined;
  const backoff = DISCOVERY_BACKOFF_MS[attempt - 1] ?? 1000;
  if (after === undefined) return backoff;
  return after > RETRY_AFTER_CAP_MS ? undefined : Math.max(backoff, after);
}

function unavailable() {
  return new BriqApiError(503, 'regional_unavailable', 'regional execution is unavailable');
}

export function unknownOutcome(requestId?: string) {
  return new BriqApiError(
    503,
    'outcome_unknown',
    'the command may have run; it was not sent again',
    undefined,
    requestId,
  );
}

/** Credentials stay within this client's bounded, expiry-aware memory cache. */
export class ExecutionRouter {
  private readonly transport: typeof fetch | undefined;
  private readonly maxCommands: number;
  private readonly mode: AccessMode;
  private readonly fetching = new Map<string, Fetch>();
  /** `lazy`: the briqs that already had a command, the next one starts their fetch. */
  private readonly commanded = new Set<string>();
  private legacyDiscovery = false;
  private createAccessRefused = false;
  private readonly cooldown = new Map<string, number>();
  private readonly cache = new Map<string, { descriptor: AccessDescriptor; remaining: number }>();
  private readonly pending = new Map<string, Promise<AccessDescriptor | null>>();

  constructor(options: ExecutionOptions | undefined, customControl: boolean) {
    this.transport = options?.fetch ?? (customControl ? undefined : globalThis.fetch);
    this.maxCommands = options?.maxCommands ?? (customControl ? 1 : 4);
    this.mode = options?.access ?? modeFromEnv();
    if (!ACCESS_MODES.includes(this.mode))
      throw new TypeError('execution access must be central, lazy, background or inline');
    if (!Number.isSafeInteger(this.maxCommands) || this.maxCommands < 1 || this.maxCommands > 16)
      throw new TypeError('execution maxCommands must be an integer from 1 to 16');
  }

  invalidate(id: string, token: string) {
    if (this.cache.get(id)?.descriptor.token === token) this.cache.delete(id);
  }

  private take(id: string): AccessDescriptor | null {
    const cached = this.cache.get(id);
    if (!cached) return null;
    if (Date.parse(cached.descriptor.expiresAt) <= Date.now() + 1000) {
      this.cache.delete(id);
      return null;
    }
    if (--cached.remaining === 0) this.cache.delete(id);
    return cached.descriptor;
  }

  async access(id: string, discover: DiscoverAccess): Promise<AccessDescriptor | null> {
    if (!this.transport || this.mode === 'central') return null;
    const cached = this.take(id);
    if (cached) return cached;
    if ((this.cooldown.get(id) ?? 0) > Date.now()) return null;
    if (this.mode !== 'inline') {
      // Never wait for access: this command goes through the API, and a later one finds it.
      // `lazy` asks for nothing until a briq has had one command.
      if (this.mode === 'background' || this.firstDone(id)) this.startFetch(id, discover);
      return null;
    }
    let pending = this.pending.get(id);
    if (!pending) {
      // Past the bound the briq goes through the API: nothing is dropped or refused.
      if (this.pending.size >= MAX_TRACKED) return null;
      pending = this.discover(id, discover)
        .then((descriptor) => {
          if (descriptor) this.store(id, descriptor);
          return descriptor;
        })
        .finally(() => this.pending.delete(id));
      this.pending.set(id, pending);
    }
    if (!(await pending)) return null;
    // Concurrent callers claim distinct reserved units synchronously before sending.
    return this.take(id) ?? this.access(id, discover);
  }

  private store(id: string, descriptor: AccessDescriptor) {
    // Eviction only burns unused reservations; it never replenishes their authority.
    for (const [key, value] of this.cache)
      if (Date.parse(value.descriptor.expiresAt) <= Date.now() + 1000) this.cache.delete(key);
    if (this.cache.size >= MAX_TRACKED) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id, { descriptor, remaining: descriptor.maxCommands ?? 1 });
  }

  /**
   * What a create sends to get the first command's access with its answer: the body of
   * `POST /v1/briqs/{id}/access`. Nothing when commands go through the control API anyway.
   */
  accessRequest(): { version: 1; operations: ['exec']; maxCommands?: number } | undefined {
    if (!this.transport || this.createAccessRefused || this.mode !== 'inline') return undefined;
    return {
      version: 1,
      operations: ['exec'],
      ...(this.legacyDiscovery || this.maxCommands === 1 ? {} : { maxCommands: this.maxCommands }),
    };
  }

  /** Whether `id` already had a command; records this one. The set is bounded, oldest out. */
  private firstDone(id: string): boolean {
    if (this.commanded.has(id)) return true;
    if (this.commanded.size >= MAX_TRACKED)
      this.commanded.delete(this.commanded.keys().next().value!);
    this.commanded.add(id);
    return false;
  }

  /**
   * Starts fetching the access of a running briq in the background: at most `MAX_BACKGROUND` calls
   * at a time in the process, the rest queued in order. Never rejects. Does nothing in `inline`
   * mode, or when the briq is already being fetched, and nothing in `central` or `lazy` mode
   * either: a running briq never fetches, or waits for its second command.
   */
  fetchInBackground(id: string, discover: DiscoverAccess) {
    if (this.mode === 'background') this.startFetch(id, discover);
  }

  private startFetch(id: string, discover: DiscoverAccess) {
    if (!this.transport || this.mode === 'inline' || this.fetching.has(id)) return;
    if (this.fetching.size >= MAX_TRACKED) return;
    const entry: Fetch = { cancelled: false, abort: new AbortController() };
    this.fetching.set(id, entry);
    void this.runInBackground(id, entry, discover);
  }

  /** The briq is gone or going: drop its access and its queued fetch, and ignore an answer still on its way. */
  forget(id: string) {
    const entry = this.fetching.get(id);
    if (entry) {
      entry.cancelled = true;
      entry.abort.abort();
    }
    this.fetching.delete(id);
    this.commanded.delete(id);
    this.cache.delete(id);
    this.cooldown.delete(id);
  }

  private async runInBackground(id: string, entry: Fetch, discover: DiscoverAccess) {
    await acquire();
    try {
      if (entry.cancelled) return;
      let descriptor: AccessDescriptor | null = null;
      try {
        descriptor = await this.discover(id, discover, entry);
      } catch {
        // An invalid descriptor is dropped: commands keep going through the API for a moment.
        this.holdOff(id, FALLBACK_COOLDOWN_MS);
      }
      if (descriptor && !entry.cancelled) this.store(id, descriptor);
    } finally {
      release();
      if (this.fetching.get(id) === entry) this.fetching.delete(id);
    }
  }

  /** An API that refused `access` on a create: stop sending it. */
  noCreateAccess() {
    this.createAccessRefused = true;
  }

  /**
   * Keep the access a create answered with (`access`, by briq id), under the key `access()`
   * uses, after the same checks. Anything invalid is dropped: the first command asks for its own.
   */
  /** Keeps the grants of `ids` only: an answer cannot hand over access to a briq it did not create. */
  seed(access: unknown, ids: readonly string[]) {
    if (!this.transport) return;
    if (!access || typeof access !== 'object') return;
    for (const [id, value] of Object.entries(access)) {
      if (!ids.includes(id)) continue;
      try {
        this.store(id, this.validate(id, value));
      } catch {}
    }
  }

  private async discover(
    id: string,
    discover: DiscoverAccess,
    entry?: Fetch,
  ): Promise<AccessDescriptor | null> {
    const stopped = () => entry?.cancelled === true;
    const signal = entry?.abort.signal;
    let value: unknown;
    const requestedCommands =
      this.legacyDiscovery || this.maxCommands === 1 ? undefined : this.maxCommands;
    // No command has been sent while access is discovered, so a failure that is not got past (a
    // refusal, no route, a gateway that stays down) leaves the command to the API route, which
    // answers for itself: a key it refuses it refuses there too. Only an invalid descriptor is an error.
    try {
      try {
        value = await this.retrying(() => discover(requestedCommands, signal), stopped);
      } catch (error) {
        // An older API rejects the additional discovery field before admission. No command
        // has been sent. Authentication, policy, quota and transport failures never negotiate.
        if (
          requestedCommands === undefined ||
          !(error instanceof BriqApiError) ||
          error.status !== 400 ||
          error.code !== 'validation'
        )
          throw error;
        this.legacyDiscovery = true;
        value = await this.retrying(() => discover(undefined, signal), stopped);
      }
    } catch (error) {
      if (stopped()) return null;
      const noRoute = error instanceof BriqApiError && error.code === 'no_regional_route';
      this.holdOff(id, noRoute ? NO_ROUTE_COOLDOWN_MS : FALLBACK_COOLDOWN_MS);
      return null;
    }
    return this.validate(id, value);
  }

  /** Runs one discovery call, again after a retryable failure, within the attempt and wait bounds. */
  private async retrying<T>(call: () => Promise<T>, stopped: () => boolean): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error) {
        const wait = retryDelay(error, attempt);
        if (wait === undefined || stopped()) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (stopped()) throw error;
      }
    }
  }

  /** Sends the briq's commands through the API, without asking for regional access, for `ms`. */
  private holdOff(id: string, ms: number) {
    this.cooldown.delete(id);
    this.cooldown.set(id, Date.now() + ms);
    if (this.cooldown.size > MAX_TRACKED) this.cooldown.delete(this.cooldown.keys().next().value!);
  }

  private validate(id: string, value: unknown): AccessDescriptor {
    const descriptor = value as Partial<AccessDescriptor> | null;
    let origin: URL | undefined;
    try {
      origin = new URL(descriptor?.origin ?? '');
    } catch {}
    if (
      !descriptor ||
      descriptor.version !== 1 ||
      descriptor.briqId !== id ||
      typeof descriptor.region !== 'string' ||
      !descriptor.region ||
      !origin ||
      origin.protocol !== 'https:' ||
      origin.username ||
      origin.password ||
      descriptor.origin !== origin.origin ||
      !Array.isArray(descriptor.operations) ||
      descriptor.operations.length !== 1 ||
      descriptor.operations[0] !== 'exec' ||
      !Array.isArray(descriptor.transports) ||
      descriptor.transports.length !== 1 ||
      descriptor.transports[0] !== 'http' ||
      typeof descriptor.token !== 'string' ||
      !descriptor.token ||
      descriptor.token.length > 16_384 ||
      /\s/.test(descriptor.token) ||
      typeof descriptor.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(descriptor.expiresAt)) ||
      Date.parse(descriptor.expiresAt) <= Date.now() + 1000 ||
      Date.parse(descriptor.expiresAt) > Date.now() + 65_000 ||
      typeof descriptor.routeGeneration !== 'string' ||
      !descriptor.routeGeneration ||
      (descriptor.maxCommands !== undefined &&
        (!Number.isSafeInteger(descriptor.maxCommands) ||
          descriptor.maxCommands < 1 ||
          descriptor.maxCommands > this.maxCommands))
    )
      throw new BriqApiError(502, 'invalid_access', 'the API returned invalid execution access');
    return descriptor as AccessDescriptor;
  }

  async send(descriptor: AccessDescriptor, path: string, body: unknown): Promise<Response> {
    // No command was sent when the credential expires while preparing its request.
    if (Date.parse(descriptor.expiresAt) <= Date.now() + 1000) throw unavailable();
    try {
      const init = {
        method: 'POST',
        headers: {
          authorization: `Bearer ${descriptor.token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        credentials: 'omit' as const,
        redirect: 'error' as const,
        cache: 'no-store' as const,
        referrerPolicy: 'no-referrer' as const,
        // Covers the bounded regional operation envelope and response transport.
        signal: AbortSignal.timeout(95_000),
      };
      const response = await this.transport!(`${descriptor.origin}${path}`, init);
      if (!response.ok) this.invalidate(descriptor.briqId, descriptor.token);
      if (response.status !== 401 && response.status !== 403) return response;
      // The gateway answers these before it calls the authority: nothing ran. The grant stays
      // invalidated, and the API runs the command once.
      response.body?.cancel().catch(() => {});
      this.holdOff(descriptor.briqId, FALLBACK_COOLDOWN_MS);
      throw new RegionalNotReached();
    } catch (error) {
      if (error instanceof RegionalNotReached) throw error;
      this.invalidate(descriptor.briqId, descriptor.token);
      // No connection was made: nothing of the command was sent, so the API may run it. Anything
      // after the request may have left is unknown, and never repeated.
      if (neverConnected(error)) {
        this.holdOff(descriptor.briqId, FALLBACK_COOLDOWN_MS);
        throw new RegionalNotReached();
      }
      throw unknownOutcome();
    }
  }
}
