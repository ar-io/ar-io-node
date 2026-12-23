/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { LRUCache } from 'lru-cache';
import { TokenBucket } from 'limiter';
import winston from 'winston';

import { RootTxLookupResult } from '../types.js';
import { VerifiedLocateResult } from '../data/verified-item-locator.js';
import {
  IndexedRemoteLocation,
  isCanonicalId,
} from './ar-io-offsets-builder.js';

/** A root hint from a remote source, checked by {@link parseRemoteHint}. */
export interface RemoteHint {
  rootTxId: string;
  /** What the source claimed; each is compared with the index walk. */
  claimed: {
    rootOffset?: number;
    rootDataOffset?: number;
    size?: number;
    dataSize?: number;
  };
}

const isOffset = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Reads a remote root TX answer as a hint: the root it names, which must be a
 * canonical ID other than `id`, and whatever offsets and sizes it claims,
 * each a safe non-negative integer (offsets with a non-empty header between
 * them) or absent. Its path and content type are ignored: everything
 * answered is computed from the root's own bundle index.
 *
 * @returns the hint, or `undefined` when the answer is unusable.
 */
export function parseRemoteHint(
  id: string,
  result: RootTxLookupResult | undefined,
): RemoteHint | undefined {
  if (result === undefined || result === null || typeof result !== 'object') {
    return undefined;
  }
  const { rootTxId, rootOffset, rootDataOffset, size, dataSize } = result;
  if (!isCanonicalId(id) || !isCanonicalId(rootTxId) || rootTxId === id) {
    return undefined;
  }
  for (const value of [rootOffset, rootDataOffset, size, dataSize]) {
    if (value !== undefined && !isOffset(value)) {
      return undefined;
    }
  }
  if (
    rootOffset !== undefined &&
    rootDataOffset !== undefined &&
    rootDataOffset <= rootOffset
  ) {
    return undefined;
  }
  return {
    rootTxId,
    claimed: { rootOffset, rootDataOffset, size, dataSize },
  };
}

/**
 * Locates and authenticates `id` in `rootTxId` (see `VerifiedItemLocator`).
 * Errors, including an abort, throw.
 */
export type LocateInIndex = (args: {
  id: string;
  rootTxId: string;
  /** The hint's payload offset, to read only the items containing it. */
  targetDataOffset?: number;
  /**
   * The hint's item (header) offset: only the entry starting there is a
   * candidate, so a hint naming one copy of an item verifies that copy.
   */
  targetItemOffset?: number;
  signal: AbortSignal;
}) => Promise<VerifiedLocateResult>;

/** How a remote offsets lookup ended. */
export type RemoteLocateOutcome =
  | { outcome: 'found'; location: IndexedRemoteLocation }
  | {
      outcome:
        | 'no_hint'
        | 'invalid_hint'
        | 'not_found'
        | 'mismatch'
        | 'too_large'
        | 'unverifiable'
        | 'invalid_index'
        | 'walk_limit';
    };

/**
 * Asks a remote source for a hint naming `id`'s root, then computes the
 * location from that root's own bundle index. The hint's claims are never
 * answered, only compared: when the hint claimed offsets or sizes and the
 * index disagrees (including an index that does not place the item at the
 * claimed payload offset), the outcome is `mismatch`, a red flag logged at
 * warn. A hint without offsets is searched for by ID (`not_found` when the
 * root's index does not contain it).
 *
 * Errors, including an abort of `signal`, throw.
 */
export async function locateFromRemoteHint({
  id,
  lookupHint,
  locate,
  signal,
  log,
  onHintRejected,
}: {
  id: string;
  /** Asks the remote sources; given the lookup's deadline signal. */
  lookupHint: (signal: AbortSignal) => Promise<RootTxLookupResult | undefined>;
  locate: LocateInIndex;
  signal: AbortSignal;
  log?: winston.Logger;
  /**
   * Called when the hint proved wrong (unparseable, or the root's index does
   * not authenticate the item it named, or disagrees with its offsets), e.g.
   * to evict it from the hint source's cache so the next attempt asks again.
   */
  onHintRejected?: () => void;
}): Promise<RemoteLocateOutcome> {
  const outcome = await locateFromRemoteHintOnce({
    id,
    lookupHint,
    locate,
    signal,
    log,
  });
  if (REJECTED_HINT_OUTCOMES.has(outcome.outcome)) {
    onHintRejected?.();
  }
  return outcome;
}

/** Outcomes that show a hint was wrong (not merely too costly to check). */
const REJECTED_HINT_OUTCOMES: ReadonlySet<RemoteLocateOutcome['outcome']> =
  new Set(['invalid_hint', 'not_found', 'mismatch', 'invalid_index']);

async function locateFromRemoteHintOnce({
  id,
  lookupHint,
  locate,
  signal,
  log,
}: {
  id: string;
  lookupHint: (signal: AbortSignal) => Promise<RootTxLookupResult | undefined>;
  locate: LocateInIndex;
  signal: AbortSignal;
  log?: winston.Logger;
}): Promise<RemoteLocateOutcome> {
  const answer = await lookupHint(signal);
  signal.throwIfAborted();
  if (answer === undefined) {
    return { outcome: 'no_hint' };
  }
  const hint = parseRemoteHint(id, answer);
  if (hint === undefined) {
    return { outcome: 'invalid_hint' };
  }
  const { claimed } = hint;
  const claimsOffsets =
    claimed.rootOffset !== undefined || claimed.rootDataOffset !== undefined;
  const result = await locate({
    id,
    rootTxId: hint.rootTxId,
    targetDataOffset: claimed.rootDataOffset,
    targetItemOffset: claimed.rootOffset,
    signal,
  });
  const located = result.outcome === 'found' ? result.location : undefined;
  const disagrees =
    located !== undefined &&
    ((claimed.rootOffset !== undefined &&
      claimed.rootOffset !== located.itemOffset) ||
      (claimed.rootDataOffset !== undefined &&
        claimed.rootDataOffset !== located.dataOffset) ||
      (claimed.size !== undefined && claimed.size !== located.itemSize) ||
      (claimed.dataSize !== undefined &&
        claimed.dataSize !== located.dataSize));
  if ((result.outcome === 'not_found' && claimsOffsets) || disagrees) {
    log?.warn(
      'Remote offsets hint disagrees with the root bundle index; not answering',
      {
        id,
        rootTxId: hint.rootTxId,
        claimed,
        located:
          located === undefined
            ? null
            : {
                itemOffset: located.itemOffset,
                dataOffset: located.dataOffset,
                itemSize: located.itemSize,
                dataSize: located.dataSize,
              },
      },
    );
    return { outcome: 'mismatch' };
  }
  if (result.outcome !== 'found') {
    return { outcome: result.outcome };
  }
  return {
    outcome: 'found',
    location: {
      rootTxId: hint.rootTxId,
      // Intermediate nested-bundle IDs come from headers that are not
      // authenticated, so only a top-level item's path ([root]) is passed on;
      // the root-relative offsets are enough for a nested one.
      path:
        result.location.path.length === 1 ? result.location.path : undefined,
      rootOffset: result.location.itemOffset,
      rootDataOffset: result.location.dataOffset,
      size: result.location.itemSize,
      dataSize: result.location.dataSize,
    },
  };
}

/**
 * The hop count the offsets route passes to
 * {@link RemoteOffsetsLookup.forRequest}, from the raw `X-AR-IO-Hops` header:
 * 0 only when the header is absent or exactly a decimal zero, else 1. Any
 * positive count (however large, never converted to a number), a malformed
 * value or a repeated header is treated as forwarded, so it never triggers
 * the remote step. GraphQL keeps its own parser (`parseGqlHops`).
 */
export function offsetsRequestHops(
  value: string | string[] | undefined,
): 0 | 1 {
  if (value === undefined) {
    return 0;
  }
  if (typeof value !== 'string') {
    return 1;
  }
  // HTTP optional whitespace only (space, tab), never other Unicode spaces.
  return /^[ \t]*0+[ \t]*$/.test(value) ? 0 : 1;
}

/**
 * Whether the offsets route's 404 must be `no-store`: when the remote step
 * was offered and missed (a miss can be transient), or when the feature is
 * enabled but the step was withheld because the request carried
 * `X-AR-IO-Hops` (a caller without it could get an answer). Those are the
 * only responses that depend on the hop count, so the route sends no `Vary`
 * on it. Every other 404 keeps its cache lifetime.
 */
export function offsetsNotFoundNoStore({
  remoteOffered,
  remoteEnabled,
  hops,
}: {
  remoteOffered: boolean;
  remoteEnabled: boolean;
  hops: number;
}): boolean {
  return remoteOffered || (remoteEnabled && hops > 0);
}

/** Why a remote offsets lookup was not made, or how it ended. */
export type RemoteOffsetsOutcome =
  | RemoteLocateOutcome['outcome']
  | 'error'
  | 'timeout'
  | 'aborted'
  | 'negative_cached'
  | 'coalesced'
  | 'saturated'
  | 'rate_limited'
  | 'conflict'
  | 'cache_hit';

/** Outcomes remembered as a miss for the negative-cache TTL. */
const NEGATIVE_OUTCOMES: ReadonlySet<RemoteOffsetsOutcome> = new Set([
  'no_hint',
  'invalid_hint',
  'not_found',
  'mismatch',
  'error',
  'timeout',
  'too_large',
  'unverifiable',
  'invalid_index',
  'walk_limit',
]);

interface InFlight {
  promise: Promise<IndexedRemoteLocation | undefined>;
  controller: AbortController;
  waiters: number;
}

/**
 * Resolves with `promise`, or with `undefined` as soon as `signal` aborts.
 * A later rejection of `promise` is handled, never left unhandled.
 */
function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | undefined> {
  if (signal === undefined) {
    return promise;
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Guards the remote step of `GET /ar-io/offsets/:id`, which a public request
 * can trigger:
 *
 * - a kill switch (`enabled`); while off, nothing else is set up;
 * - loop prevention: only a request that has passed through no other gateway
 *   (`X-AR-IO-Hops` 0 or absent) may trigger it;
 * - a positive cache of authenticated locations (10,000 IDs for an hour), so
 *   repeat requests neither walk nor verify again nor spend tokens;
 * - a negative cache: an ID whose lookup ended without an answer is not
 *   looked up again for `negativeCacheTtlMs`;
 * - coalescing: concurrent requests for one ID share one lookup, unless that
 *   lookup was abandoned by all its waiters, in which case a new one starts;
 * - a concurrency cap: with `maxConcurrency` lookups in flight, another ID is
 *   a miss at once rather than queued;
 * - a token bucket of its own (`ratePerMinute`), checked before any remote
 *   call, so random-ID traffic cannot drain the limits and breakers the data
 *   path shares; when empty, a miss at once;
 * - one deadline (`timeoutMs`) for the whole lookup (hint, walk and
 *   verification); when every request waiting on a lookup has gone away
 *   (client disconnect), it is aborted. The slot is released however it ends.
 *
 * Rate-limited, saturated, conflicting and client-aborted lookups are not
 * negative-cached: they reached no answer about the ID.
 */
export class RemoteOffsetsLookup {
  private readonly enabled: boolean;
  private readonly maxConcurrency: number;
  private readonly timeoutMs: number;
  private readonly resolve: (
    id: string,
    signal: AbortSignal,
  ) => Promise<RemoteLocateOutcome>;
  private readonly onOutcome?: (outcome: RemoteOffsetsOutcome) => void;
  private readonly negativeCache?: LRUCache<string, true>;
  private readonly positiveCache?: LRUCache<string, IndexedRemoteLocation>;
  private readonly rateLimiter?: { tryRemoveTokens(count: number): boolean };
  private readonly inFlight = new Map<string, InFlight>();
  private slotsHeld = 0;

  constructor({
    enabled,
    maxConcurrency,
    negativeCacheTtlMs,
    negativeCacheMaxSize = 10_000,
    positiveCacheTtlMs = 60 * 60 * 1000,
    positiveCacheMaxSize = 10_000,
    timeoutMs,
    ratePerMinute,
    rateLimiter,
    resolve,
    onOutcome,
    now,
  }: {
    enabled: boolean;
    maxConcurrency: number;
    negativeCacheTtlMs: number;
    negativeCacheMaxSize?: number;
    positiveCacheTtlMs?: number;
    positiveCacheMaxSize?: number;
    /** Deadline for one whole lookup. */
    timeoutMs: number;
    /** Lookups started per minute (burst: up to 10). */
    ratePerMinute: number;
    /** Replaces the token bucket built from `ratePerMinute` (tests). */
    rateLimiter?: { tryRemoveTokens(count: number): boolean };
    resolve: (id: string, signal: AbortSignal) => Promise<RemoteLocateOutcome>;
    /** Told the outcome of every request that could use it, e.g. a metric. */
    onOutcome?: (outcome: RemoteOffsetsOutcome) => void;
    /** Clock for the caches, in milliseconds (tests). */
    now?: () => number;
  }) {
    this.enabled = enabled;
    this.maxConcurrency = maxConcurrency;
    this.timeoutMs = timeoutMs;
    this.resolve = resolve;
    this.onOutcome = onOutcome;
    if (!enabled) {
      // Nothing to set up, and nothing that could fail at startup.
      return;
    }
    const clock = now !== undefined ? { perf: { now }, ttlResolution: 0 } : {};
    this.negativeCache = new LRUCache<string, true>({
      max: Math.max(1, negativeCacheMaxSize),
      ttl: Math.max(1, negativeCacheTtlMs),
      ...clock,
    });
    this.positiveCache = new LRUCache<string, IndexedRemoteLocation>({
      max: Math.max(1, positiveCacheMaxSize),
      ttl: Math.max(1, positiveCacheTtlMs),
      ...clock,
    });
    if (rateLimiter !== undefined) {
      this.rateLimiter = rateLimiter;
    } else {
      const burst = Math.max(1, Math.min(10, ratePerMinute));
      const bucket = new TokenBucket({
        bucketSize: burst,
        tokensPerInterval: Math.max(1, ratePerMinute),
        interval: 'minute',
      });
      // Seeded full, as PeersRootTxIndex does: the bucket bounds sustained
      // load, not the first lookups after boot.
      bucket.content = burst;
      this.rateLimiter = bucket;
    }
  }

  /**
   * The `lookupRemote` dependency for one offsets request, or `undefined`
   * when this request may not trigger a remote lookup (disabled, or `hops`
   * says it came through another gateway). `signal` is the request's own,
   * aborted when the client goes away. `localRootTxId`, when this node's own
   * data already names the item's root, rejects a location in another root
   * (`conflict`).
   */
  forRequest(
    id: string,
    hops: number,
    signal?: AbortSignal,
    localRootTxId?: string,
  ): (() => Promise<IndexedRemoteLocation | undefined>) | undefined {
    // A non-canonical alias of an ID never reaches the remote step (its hint
    // would be rejected anyway), so it spends no token: the local answer
    // stands, as before.
    if (!this.enabled || hops > 0 || !isCanonicalId(id)) {
      return undefined;
    }
    return async () => {
      const location = await this.lookup(id, signal);
      if (
        location !== undefined &&
        localRootTxId !== undefined &&
        location.rootTxId !== localRootTxId
      ) {
        this.onOutcome?.('conflict');
        return undefined;
      }
      return location;
    };
  }

  /** Whether the remote step is enabled at all (OFFSETS_REMOTE_LOOKUP_ENABLED). */
  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Looks `id` up through the guards. Never throws. */
  async lookup(
    id: string,
    signal?: AbortSignal,
  ): Promise<IndexedRemoteLocation | undefined> {
    if (!this.enabled || signal?.aborted === true || !isCanonicalId(id)) {
      return undefined;
    }
    const cached = this.positiveCache?.get(id);
    if (cached !== undefined) {
      this.onOutcome?.('cache_hit');
      return cached;
    }
    if (this.negativeCache?.get(id) !== undefined) {
      this.onOutcome?.('negative_cached');
      return undefined;
    }
    const pending = this.inFlight.get(id);
    // A lookup every waiter abandoned is aborted; never join it.
    if (pending !== undefined && !pending.controller.signal.aborted) {
      this.onOutcome?.('coalesced');
      return this.wait(pending, signal);
    }
    if (this.inFlightCount >= this.maxConcurrency) {
      this.onOutcome?.('saturated');
      return undefined;
    }
    if (this.rateLimiter?.tryRemoveTokens(1) !== true) {
      this.onOutcome?.('rate_limited');
      return undefined;
    }

    const controller = new AbortController();
    const entry: InFlight = {
      controller,
      waiters: 0,
      promise: Promise.resolve(undefined),
    };
    entry.promise = this.run(id, controller).finally(() => {
      if (this.inFlight.get(id) === entry) {
        this.inFlight.delete(id);
      }
    });
    this.inFlight.set(id, entry);
    return this.wait(entry, signal);
  }

  /**
   * Concurrency slots held: lookups whose source work has not settled yet,
   * including work abandoned at the deadline or by every client.
   */
  get inFlightCount(): number {
    return this.slotsHeld;
  }

  /**
   * Waits for a shared lookup on behalf of one request. An aborted request
   * stops waiting, and the last waiter to go aborts the lookup.
   */
  private async wait(
    entry: InFlight,
    signal: AbortSignal | undefined,
  ): Promise<IndexedRemoteLocation | undefined> {
    entry.waiters++;
    try {
      return await untilAborted(entry.promise, signal);
    } finally {
      entry.waiters--;
      if (signal?.aborted === true && entry.waiters === 0) {
        entry.controller.abort(
          new DOMException('Every request went away', 'AbortError'),
        );
      }
    }
  }

  private async run(
    id: string,
    controller: AbortController,
  ): Promise<IndexedRemoteLocation | undefined> {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new DOMException('Remote offsets lookup timed out', 'TimeoutError'),
      );
    }, this.timeoutMs);
    let outcome: RemoteOffsetsOutcome;
    let location: IndexedRemoteLocation | undefined;
    // The work holds a concurrency slot until it settles, even after the
    // deadline or every client has abandoned it, so work that does not stop
    // on the signal still counts against OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY
    // (it is bounded only by its own timeouts). The waiters are not held: the
    // answer is raced with the abort.
    this.slotsHeld++;
    const work = (async () => this.resolve(id, controller.signal))();
    try {
      work.then(
        () => this.slotsHeld--,
        () => this.slotsHeld--,
      );
      const result = await untilAborted(work, controller.signal);
      if (result === undefined) {
        outcome = timedOut ? 'timeout' : 'aborted';
      } else {
        outcome = result.outcome;
        if (result.outcome === 'found') {
          location = result.location;
        }
      }
    } catch {
      outcome = timedOut
        ? 'timeout'
        : controller.signal.aborted
          ? 'aborted'
          : 'error';
    } finally {
      clearTimeout(timer);
    }
    // Once the answer is in, abort whatever source work is still bound to
    // the signal (e.g. a peer request a circuit breaker timed out on), so
    // none of it outlives the slot this lookup held. A no-op when the
    // lookup already timed out or was abandoned.
    work.then(
      () => controller.abort(),
      () => controller.abort(),
    );
    if (location !== undefined) {
      this.positiveCache?.set(id, location);
    } else if (NEGATIVE_OUTCOMES.has(outcome)) {
      this.negativeCache?.set(id, true);
    }
    this.onOutcome?.(outcome);
    return location;
  }
}
