/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { LRUCache } from 'lru-cache';

import { RootTxLookupResult } from '../types.js';

/**
 * Source labels (see `CompositeRootTxIndex`) of the remote root TX sources an
 * offsets answer may come from: the ones that can carry complete root-relative
 * offsets. Never `graphql`, `gateways` or `hyperbeam`, and never the local
 * sources, which the route has already asked.
 */
export const REMOTE_OFFSETS_SOURCES: ReadonlySet<string> = new Set([
  'peers',
  'turbo',
  'cdb64-remote',
]);

/** Accepts only a remote result with both root offsets. */
export const hasRootOffsets = (result: RootTxLookupResult): boolean =>
  result.rootOffset !== undefined && result.rootDataOffset !== undefined;

/**
 * The data attributes the data path stores after confirming a root TX index
 * location by its header (`RootParentDataSource`, the `root TX index` write):
 * the root and both offsets, and the sizes only when the source reported the
 * payload size.
 */
export function confirmedLocationAttributes(
  location: RootTxLookupResult & { rootOffset: number; rootDataOffset: number },
): Record<string, unknown> {
  const attributes: Record<string, unknown> = {
    rootTransactionId: location.rootTxId,
    rootDataItemOffset: location.rootOffset,
    rootDataOffset: location.rootDataOffset,
  };
  if (location.dataSize !== undefined) {
    if (location.size !== undefined) {
      attributes.itemSize = location.size;
    }
    attributes.size = location.dataSize;
  }
  return attributes;
}

/** Why a remote offsets lookup was not made or found nothing. */
export type RemoteOffsetsOutcome =
  | 'found'
  | 'not_found'
  | 'error'
  | 'negative_cached'
  | 'coalesced'
  | 'saturated';

/**
 * Guards the remote step of `GET /ar-io/offsets/:id` (a remote root TX lookup
 * plus a header read to confirm it), which a public request can trigger:
 *
 * - a kill switch (`enabled`);
 * - loop prevention: only a request that has passed through no other gateway
 *   (`X-AR-IO-Hops` 0 or absent) may trigger it, so a peer asking us never
 *   makes us ask the network;
 * - a negative cache: an ID nothing confirmed is not looked up again for
 *   `negativeCacheTtlMs`;
 * - coalescing: concurrent requests for one ID share one lookup;
 * - a concurrency cap: with `maxConcurrency` lookups in flight, another ID is
 *   a miss at once rather than queued.
 */
export class RemoteOffsetsLookup {
  private readonly enabled: boolean;
  private readonly maxConcurrency: number;
  private readonly resolve: (
    id: string,
  ) => Promise<RootTxLookupResult | undefined>;
  private readonly onOutcome?: (outcome: RemoteOffsetsOutcome) => void;
  private readonly negativeCache: LRUCache<string, true>;
  private readonly inFlight = new Map<
    string,
    Promise<RootTxLookupResult | undefined>
  >();

  constructor({
    enabled,
    maxConcurrency,
    negativeCacheTtlMs,
    negativeCacheMaxSize = 10_000,
    resolve,
    onOutcome,
    now,
  }: {
    enabled: boolean;
    maxConcurrency: number;
    negativeCacheTtlMs: number;
    negativeCacheMaxSize?: number;
    /** The guarded lookup: returns only confirmed locations. */
    resolve: (id: string) => Promise<RootTxLookupResult | undefined>;
    /** Told the outcome of every attempted lookup, e.g. for a metric. */
    onOutcome?: (outcome: RemoteOffsetsOutcome) => void;
    /** Clock for the negative cache, in milliseconds (tests). */
    now?: () => number;
  }) {
    this.enabled = enabled;
    this.maxConcurrency = maxConcurrency;
    this.resolve = resolve;
    this.onOutcome = onOutcome;
    this.negativeCache = new LRUCache<string, true>({
      max: negativeCacheMaxSize,
      ttl: Math.max(1, negativeCacheTtlMs),
      ...(now !== undefined ? { perf: { now }, ttlResolution: 0 } : {}),
    });
  }

  /**
   * The `lookupRemote` dependency for one offsets request, or `undefined`
   * when this request may not trigger a remote lookup (disabled, or `hops`
   * says it came through another gateway).
   */
  forRequest(
    id: string,
    hops: number,
  ): (() => Promise<RootTxLookupResult | undefined>) | undefined {
    if (!this.enabled || hops > 0) {
      return undefined;
    }
    return () => this.lookup(id);
  }

  /** Looks `id` up through the guards. Never throws. */
  async lookup(id: string): Promise<RootTxLookupResult | undefined> {
    if (this.negativeCache.get(id) !== undefined) {
      this.onOutcome?.('negative_cached');
      return undefined;
    }
    const pending = this.inFlight.get(id);
    if (pending !== undefined) {
      this.onOutcome?.('coalesced');
      return pending;
    }
    if (this.inFlight.size >= this.maxConcurrency) {
      // Not cached as a miss: nothing was asked.
      this.onOutcome?.('saturated');
      return undefined;
    }
    const lookup = this.run(id).finally(() => {
      this.inFlight.delete(id);
    });
    this.inFlight.set(id, lookup);
    return lookup;
  }

  private async run(id: string): Promise<RootTxLookupResult | undefined> {
    let result: RootTxLookupResult | undefined;
    try {
      result = await this.resolve(id);
    } catch {
      this.negativeCache.set(id, true);
      this.onOutcome?.('error');
      return undefined;
    }
    if (result === undefined) {
      this.negativeCache.set(id, true);
      this.onOutcome?.('not_found');
      return undefined;
    }
    this.onOutcome?.('found');
    return result;
  }
}
