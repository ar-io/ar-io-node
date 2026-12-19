/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  confirmedLocationAttributes,
  hasRootOffsets,
  REMOTE_OFFSETS_SOURCES,
  RemoteOffsetsLookup,
  RemoteOffsetsOutcome,
} from './ar-io-offsets-remote.js';
import { resolveRootTxOffsets } from './ar-io-offsets-builder.js';
import { RootTxLookupResult } from '../types.js';

const ITEM_ID = 'wndEaLf1BwnhuNmpDisdl0wWLnIrsVhQnPE0W24cWM8';
const OTHER_ID = '0_pwOe0QSOnK8v-jkHuQDJxRz-bPDcXzGODGtXeKRQk';
const ROOT_TX_ID = 'MOXw-sA3FeiSRCfXlohVkwKKoUioYYIFmSawV3UzgSg';

const FOUND: RootTxLookupResult = {
  rootTxId: ROOT_TX_ID,
  rootOffset: 19512,
  rootDataOffset: 20788,
  size: 1293,
  dataSize: 17,
};

/** A deferred promise, to hold lookups in flight. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createLookup(
  overrides: Partial<ConstructorParameters<typeof RemoteOffsetsLookup>[0]> = {},
) {
  const calls: string[] = [];
  const outcomes: RemoteOffsetsOutcome[] = [];
  let clock = 1_000;
  const lookup = new RemoteOffsetsLookup({
    enabled: true,
    maxConcurrency: 8,
    negativeCacheTtlMs: 30_000,
    resolve: async (id) => {
      calls.push(id);
      return undefined;
    },
    onOutcome: (outcome) => outcomes.push(outcome),
    now: () => clock,
    ...overrides,
  });
  return {
    lookup,
    calls,
    outcomes,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('REMOTE_OFFSETS_SOURCES', () => {
  it('names only remote sources that can carry complete offsets', () => {
    assert.deepEqual([...REMOTE_OFFSETS_SOURCES].sort(), [
      'cdb64-remote',
      'peers',
      'turbo',
    ]);
  });

  it('accepts only results with both root offsets', () => {
    assert.equal(hasRootOffsets(FOUND), true);
    assert.equal(hasRootOffsets({ rootTxId: ROOT_TX_ID }), false);
    assert.equal(
      hasRootOffsets({ rootTxId: ROOT_TX_ID, rootOffset: 1 }),
      false,
    );
  });
});

describe('confirmedLocationAttributes', () => {
  it('stores the root, the offsets and both sizes when the payload size is known', () => {
    assert.deepEqual(
      confirmedLocationAttributes({
        ...FOUND,
        rootOffset: 19512,
        rootDataOffset: 20788,
      }),
      {
        rootTransactionId: ROOT_TX_ID,
        rootDataItemOffset: 19512,
        rootDataOffset: 20788,
        itemSize: 1293,
        size: 17,
      },
    );
  });

  it('stores no sizes without the payload size, as the data path does', () => {
    assert.deepEqual(
      confirmedLocationAttributes({
        rootTxId: ROOT_TX_ID,
        rootOffset: 19512,
        rootDataOffset: 20788,
        size: 1293,
      }),
      {
        rootTransactionId: ROOT_TX_ID,
        rootDataItemOffset: 19512,
        rootDataOffset: 20788,
      },
    );
  });
});

describe('RemoteOffsetsLookup', () => {
  it('offers no remote lookup to a request that came through another gateway', () => {
    const { lookup } = createLookup();
    assert.notEqual(lookup.forRequest(ITEM_ID, 0), undefined);
    assert.equal(lookup.forRequest(ITEM_ID, 1), undefined);
    assert.equal(lookup.forRequest(ITEM_ID, 5), undefined);
  });

  it('offers no remote lookup when disabled', () => {
    const { lookup, calls } = createLookup({ enabled: false });
    assert.equal(lookup.forRequest(ITEM_ID, 0), undefined);
    assert.deepEqual(calls, []);
  });

  it('answers a hops >= 1 request exactly as without the feature', async () => {
    const { lookup, calls } = createLookup({
      resolve: async (id) => {
        calls.push(id);
        return FOUND;
      },
    });
    const base = {
      id: ITEM_ID,
      attributes: undefined,
      lookupLocalCdb64: async () => undefined,
      getRootArweaveLocation: async () => undefined,
    };
    const forwarded = await resolveRootTxOffsets({
      ...base,
      lookupRemote: lookup.forRequest(ITEM_ID, 1),
    });
    const disabled = await resolveRootTxOffsets({
      ...base,
      lookupRemote: createLookup({ enabled: false }).lookup.forRequest(
        ITEM_ID,
        0,
      ),
    });
    const today = await resolveRootTxOffsets(base);
    assert.equal(today, undefined);
    assert.deepEqual(forwarded, today);
    assert.deepEqual(disabled, today);
    assert.deepEqual(calls, []);
  });

  it('does not ask again for a miss within the negative cache TTL, and does after it', async () => {
    const { lookup, calls, outcomes, advance } = createLookup({
      negativeCacheTtlMs: 30_000,
    });

    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    advance(29_000);
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.deepEqual(calls, [ITEM_ID]);
    advance(2_000);
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.deepEqual(calls, [ITEM_ID, ITEM_ID]);
    assert.deepEqual(outcomes, ['not_found', 'negative_cached', 'not_found']);
  });

  it('negative-caches a lookup that throws', async () => {
    const { lookup, calls, outcomes } = createLookup({
      resolve: async (id) => {
        calls.push(id);
        throw new Error('peer down');
      },
    });
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.deepEqual(calls, [ITEM_ID]);
    assert.deepEqual(outcomes, ['error', 'negative_cached']);
  });

  it('does not negative-cache a found location', async () => {
    const { lookup, calls } = createLookup({
      resolve: async (id) => {
        calls.push(id);
        return FOUND;
      },
    });
    assert.deepEqual(await lookup.lookup(ITEM_ID), FOUND);
    assert.deepEqual(await lookup.lookup(ITEM_ID), FOUND);
    assert.equal(calls.length, 2);
  });

  it('coalesces concurrent lookups for one ID into one', async () => {
    const pending = deferred<RootTxLookupResult | undefined>();
    const { lookup, calls, outcomes } = createLookup({
      resolve: (id) => {
        calls.push(id);
        return pending.promise;
      },
    });

    const results = Promise.all([
      lookup.lookup(ITEM_ID),
      lookup.lookup(ITEM_ID),
      lookup.lookup(ITEM_ID),
    ]);
    pending.resolve(FOUND);

    assert.deepEqual(await results, [FOUND, FOUND, FOUND]);
    assert.deepEqual(calls, [ITEM_ID]);
    assert.deepEqual(outcomes.sort(), ['coalesced', 'coalesced', 'found']);
  });

  it('is a miss without asking when the concurrency cap is reached', async () => {
    const pending = deferred<RootTxLookupResult | undefined>();
    const { lookup, calls, outcomes } = createLookup({
      maxConcurrency: 1,
      resolve: (id) => {
        calls.push(id);
        return pending.promise;
      },
    });

    const first = lookup.lookup(ITEM_ID);
    assert.equal(await lookup.lookup(OTHER_ID), undefined);
    assert.deepEqual(calls, [ITEM_ID]);
    assert.ok(outcomes.includes('saturated'));

    pending.resolve(FOUND);
    assert.deepEqual(await first, FOUND);

    // A saturated miss was never asked, so it is not negative-cached: once a
    // slot is free the ID is looked up.
    await lookup.lookup(OTHER_ID);
    assert.deepEqual(calls, [ITEM_ID, OTHER_ID]);
  });

  it('a saturated request is answered 404 by the route logic', async () => {
    const pending = deferred<RootTxLookupResult | undefined>();
    const { lookup, calls } = createLookup({
      maxConcurrency: 1,
      resolve: (id) => {
        calls.push(id);
        return pending.promise;
      },
    });
    const first = lookup.lookup(OTHER_ID);

    const result = await resolveRootTxOffsets({
      id: ITEM_ID,
      attributes: undefined,
      lookupLocalCdb64: async () => undefined,
      getRootArweaveLocation: async () => undefined,
      lookupRemote: lookup.forRequest(ITEM_ID, 0),
    });
    assert.equal(result, undefined);
    assert.deepEqual(calls, [OTHER_ID]);

    pending.resolve(undefined);
    await first;
  });

  it('answers a found location as peer-verified through the route logic', async () => {
    const { lookup } = createLookup({ resolve: async () => FOUND });
    const result = await resolveRootTxOffsets({
      id: ITEM_ID,
      attributes: undefined,
      lookupLocalCdb64: async () => undefined,
      getRootArweaveLocation: async () => undefined,
      lookupRemote: lookup.forRequest(ITEM_ID, 0),
    });
    assert.equal(result?.source, 'peer-verified');
    assert.equal(result?.offsets.rootTxId, ROOT_TX_ID);
  });
});
