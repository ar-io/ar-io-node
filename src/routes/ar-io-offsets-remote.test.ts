/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { strict as assert } from 'node:assert';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { before, describe, it } from 'node:test';
import {
  DataItem,
  SolanaSigner,
  bundleAndSignData,
  createData,
} from '@dha-team/arbundles';
// @ts-expect-error bs58 v4 has no type declarations
import bs58 from 'bs58';

import {
  createIndexLocator,
  locateFromRemoteHint,
  parseRemoteHint,
  RemoteLocateOutcome,
  RemoteOffsetsLookup,
  RemoteOffsetsOutcome,
} from './ar-io-offsets-remote.js';
import {
  IndexedRemoteLocation,
  resolveRootTxOffsets,
} from './ar-io-offsets-builder.js';
import { Ans104OffsetSource } from '../data/ans104-offset-source.js';
import { RootParentDataSource } from '../data/root-parent-data-source.js';
import {
  ContiguousData,
  ContiguousDataAttributesStore,
  ContiguousDataSource,
  Region,
  RootTxLookupResult,
} from '../types.js';
import { createTestLogger } from '../../test/test-logger.js';

const log = createTestLogger({ suite: 'ar-io-offsets-remote' });

/** A canonical ID's alias: same 32 bytes, non-zero padding bits. */
const aliasOf = (id: string) => {
  const last = id[42];
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return id.slice(0, 42) + alphabet[alphabet.indexOf(last) + 1];
};

/**
 * Real ANS-104 bytes, read by the real bundle index reader and header check
 * over an in-memory "chain" that, like chunk retrieval, can only read the L1
 * transaction:
 *
 *   L1 (bundle)
 *   ├─ A        an ordinary item
 *   ├─ B        an item whose payload is a byte-for-byte copy of VICTIM, so a
 *   │           header whose signature hashes to VICTIM's ID sits inside B
 *   └─ NESTED   a data item whose payload is a bundle
 *      ├─ N1
 *      └─ N2
 *
 * VICTIM is in no bundle index here.
 */
describe('remote offsets over real bundle bytes', () => {
  const L1 = randomBytes(32).toString('base64url');
  let a: DataItem;
  let b: DataItem;
  let victim: DataItem;
  let nested: DataItem;
  let n1: DataItem;
  let l1Bytes: Buffer;
  /** Where each item really is, computed from the raw bytes. */
  let truth: Record<
    'a' | 'n1',
    {
      itemOffset: number;
      dataOffset: number;
      itemSize: number;
      dataSize: number;
    }
  >;
  /** Where VICTIM's copy sits inside B's payload. */
  let forged: { itemOffset: number; dataOffset: number };

  const headerSize = (d: DataItem) => d.getRaw().length - d.rawData.length;

  before(async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const seed = privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .subarray(-32);
    const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const signer = new SolanaSigner(bs58.encode(Buffer.concat([seed, pub])));

    victim = createData('the victim item', signer);
    await victim.sign(signer);
    a = createData('item a', signer, {
      tags: [{ name: 'Content-Type', value: 'text/plain' }],
    });
    b = createData(victim.getRaw(), signer);
    n1 = createData('nested one', signer);
    const n2 = createData('nested two', signer);
    const inner = await bundleAndSignData([n1, n2], signer);
    nested = createData(inner.getRaw(), signer, {
      tags: [
        { name: 'Bundle-Format', value: 'binary' },
        { name: 'Bundle-Version', value: '2.0.0' },
      ],
    });
    const outer = await bundleAndSignData([a, b, nested], signer);
    l1Bytes = outer.getRaw();

    const first = 32 + 64 * 3;
    const aStart = first;
    const bStart = aStart + a.getRaw().length;
    const nestedStart = bStart + b.getRaw().length;
    const nestedData = nestedStart + headerSize(nested);
    const n1Start = nestedData + 32 + 64 * 2;
    truth = {
      a: {
        itemOffset: aStart,
        dataOffset: aStart + headerSize(a),
        itemSize: a.getRaw().length,
        dataSize: a.rawData.length,
      },
      n1: {
        itemOffset: n1Start,
        dataOffset: n1Start + headerSize(n1),
        itemSize: n1.getRaw().length,
        dataSize: n1.rawData.length,
      },
    };
    forged = {
      itemOffset: bStart + headerSize(b),
      dataOffset: bStart + headerSize(b) + headerSize(victim),
    };
    // Sanity: the fixture has the bytes where the truth says.
    assert.deepEqual(
      l1Bytes.subarray(
        truth.n1.dataOffset,
        truth.n1.dataOffset + truth.n1.dataSize,
      ),
      Buffer.from('nested one'),
    );
  });

  const chain: ContiguousDataSource = {
    async getData({
      id,
      region,
    }: {
      id: string;
      region?: Region;
    }): Promise<ContiguousData> {
      if (id !== L1) {
        throw new Error(`Request failed with status code 404 (${id})`);
      }
      const start = region?.offset ?? 0;
      const bytes = l1Bytes.subarray(
        start,
        region?.size !== undefined ? start + region.size : undefined,
      );
      return {
        stream: Readable.from([bytes]),
        size: bytes.length,
        verified: true,
        trusted: true,
        cached: false,
      };
    },
  };

  const writes: unknown[] = [];
  const store = {
    async getDataAttributes() {
      return undefined;
    },
    async setDataAttributes(id: string, attributes: unknown) {
      writes.push([id, attributes]);
    },
  } as unknown as ContiguousDataAttributesStore;

  const locator = () => {
    const ans104 = new Ans104OffsetSource({ log, dataSource: chain });
    const rootParent = new RootParentDataSource({
      log,
      dataSource: chain,
      dataAttributesStore: store,
      dataItemRootTxIndex: { getRootTx: async () => undefined },
      ans104OffsetSource: ans104,
    });
    return createIndexLocator({
      locateDataItemInIndex: (id, root, opts) =>
        ans104.locateDataItemInIndex(id, root, opts),
      confirmDataItemLocation: (location) =>
        rootParent.confirmDataItemLocation(location),
    });
  };

  const locate = (id: string, hint: RootTxLookupResult | undefined) =>
    locateFromRemoteHint({
      id,
      lookupHint: async () => hint,
      locate: locator(),
      signal: new AbortController().signal,
      log,
    });

  it('answers a correct hint with the offsets and sizes the index gives', async () => {
    const result = await locate(a.id, {
      rootTxId: L1,
      rootOffset: truth.a.itemOffset,
      rootDataOffset: truth.a.dataOffset,
      size: truth.a.itemSize,
      dataSize: truth.a.dataSize,
      contentType: 'text/html',
    });
    assert.deepEqual(result, {
      outcome: 'found',
      location: {
        rootTxId: L1,
        path: [L1],
        rootOffset: truth.a.itemOffset,
        rootDataOffset: truth.a.dataOffset,
        size: truth.a.itemSize,
        dataSize: truth.a.dataSize,
      },
    });
  });

  it('searches the index by ID for a root-only hint', async () => {
    const result = await locate(a.id, { rootTxId: L1 });
    assert.equal(result.outcome, 'found');
    assert.equal((result as any).location.rootDataOffset, truth.a.dataOffset);
  });

  it('ATTACK: a forged header inside another item is never answered', async () => {
    // The old check would have passed: the header at the claimed offset
    // really does hash to the victim's ID, with its payload where claimed.
    const ans104 = new Ans104OffsetSource({ log, dataSource: chain });
    const header = await ans104.parseDataItemHeader(
      L1,
      forged.itemOffset,
      victim.getRaw().length,
    );
    assert.equal(header.id, victim.id);
    assert.equal(forged.itemOffset + header.headerSize, forged.dataOffset);

    // With offsets: the index puts that offset inside B, which is not VICTIM.
    const withOffsets = await locate(victim.id, {
      rootTxId: L1,
      rootOffset: forged.itemOffset,
      rootDataOffset: forged.dataOffset,
      size: victim.getRaw().length,
    });
    assert.deepEqual(withOffsets, { outcome: 'mismatch' });

    // Root only: VICTIM is in no index table under L1.
    assert.deepEqual(await locate(victim.id, { rootTxId: L1 }), {
      outcome: 'not_found',
    });
  });

  it('is a miss when the hinted root does not contain the ID', async () => {
    const other = randomBytes(32).toString('base64url');
    assert.deepEqual(await locate(other, { rootTxId: L1 }), {
      outcome: 'not_found',
    });
  });

  it('flags a hint whose offsets disagree with the index', async () => {
    const offByOne = await locate(a.id, {
      rootTxId: L1,
      rootOffset: truth.a.itemOffset + 1,
      rootDataOffset: truth.a.dataOffset,
    });
    assert.deepEqual(offByOne, { outcome: 'mismatch' });

    const wrongSize = await locate(a.id, {
      rootTxId: L1,
      rootOffset: truth.a.itemOffset,
      rootDataOffset: truth.a.dataOffset,
      size: truth.a.itemSize + 5,
    });
    assert.deepEqual(wrongSize, { outcome: 'mismatch' });

    // A payload offset that falls in another item.
    const elsewhere = await locate(a.id, {
      rootTxId: L1,
      rootOffset: truth.n1.itemOffset,
      rootDataOffset: truth.n1.dataOffset,
    });
    assert.deepEqual(elsewhere, { outcome: 'mismatch' });
  });

  it('answers a nested item with the path the index walk took', async () => {
    const expected = {
      outcome: 'found',
      location: {
        rootTxId: L1,
        path: [L1, nested.id],
        rootOffset: truth.n1.itemOffset,
        rootDataOffset: truth.n1.dataOffset,
        size: truth.n1.itemSize,
        dataSize: truth.n1.dataSize,
      },
    };
    // A hint with offsets and a made-up path: the path is ignored.
    assert.deepEqual(
      await locate(n1.id, {
        rootTxId: L1,
        path: [L1, a.id],
        rootOffset: truth.n1.itemOffset,
        rootDataOffset: truth.n1.dataOffset,
      }),
      expected,
    );
    // A root-only hint: searched by ID, descending into NESTED.
    assert.deepEqual(await locate(n1.id, { rootTxId: L1 }), expected);
  });

  it('rejects non-canonical IDs and the item as its own root', async () => {
    assert.deepEqual(await locate(a.id, { rootTxId: aliasOf(L1) }), {
      outcome: 'invalid_hint',
    });
    assert.deepEqual(await locate(aliasOf(a.id), { rootTxId: L1 }), {
      outcome: 'invalid_hint',
    });
    assert.deepEqual(await locate(a.id, { rootTxId: a.id }), {
      outcome: 'invalid_hint',
    });
    assert.deepEqual(await locate(a.id, undefined), { outcome: 'no_hint' });
  });

  it('throws when the hinted root cannot be read', async () => {
    await assert.rejects(() =>
      locate(a.id, { rootTxId: randomBytes(32).toString('base64url') }),
    );
  });

  it('writes nothing to data attributes; a second request takes the same path', async () => {
    let resolves = 0;
    const lookup = new RemoteOffsetsLookup({
      enabled: true,
      maxConcurrency: 8,
      negativeCacheTtlMs: 30_000,
      timeoutMs: 10_000,
      ratePerMinute: 120,
      resolve: (id, signal) => {
        resolves++;
        return locateFromRemoteHint({
          id,
          signal,
          lookupHint: async () => ({ rootTxId: L1 }),
          locate: locator(),
        });
      },
    });
    for (let i = 0; i < 2; i++) {
      const result = await resolveRootTxOffsets({
        id: a.id,
        attributes: await store.getDataAttributes(a.id),
        lookupLocalCdb64: async () => undefined,
        getRootArweaveLocation: async () => undefined,
        lookupRemote: lookup.forRequest(a.id, 0),
      });
      assert.equal(result?.source, 'peer-verified');
      assert.equal(result?.offsets.dataSize, truth.a.dataSize);
    }
    assert.equal(resolves, 2);
    assert.deepEqual(writes, []);
  });
});

const ITEM_ID = 'wndEaLf1BwnhuNmpDisdl0wWLnIrsVhQnPE0W24cWM8';
const OTHER_ID = '0_pwOe0QSOnK8v-jkHuQDJxRz-bPDcXzGODGtXeKRQk';
const ROOT_TX_ID = 'MOXw-sA3FeiSRCfXlohVkwKKoUioYYIFmSawV3UzgSg';

const LOCATION: IndexedRemoteLocation = {
  rootTxId: ROOT_TX_ID,
  path: [ROOT_TX_ID],
  rootOffset: 19512,
  rootDataOffset: 20788,
  size: 1293,
  dataSize: 17,
};
const FOUND: RemoteLocateOutcome = { outcome: 'found', location: LOCATION };
const NOT_FOUND: RemoteLocateOutcome = { outcome: 'not_found' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = () => new Promise((r) => setImmediate(r));

function createLookup(
  overrides: Partial<ConstructorParameters<typeof RemoteOffsetsLookup>[0]> = {},
) {
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const outcomes: RemoteOffsetsOutcome[] = [];
  let clock = 1_000;
  const lookup = new RemoteOffsetsLookup({
    enabled: true,
    maxConcurrency: 8,
    negativeCacheTtlMs: 30_000,
    timeoutMs: 10_000,
    ratePerMinute: 120,
    resolve: async (id, signal) => {
      calls.push(id);
      signals.push(signal);
      return NOT_FOUND;
    },
    onOutcome: (outcome) => outcomes.push(outcome),
    now: () => clock,
    ...overrides,
  });
  return {
    lookup,
    calls,
    signals,
    outcomes,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('parseRemoteHint', () => {
  it('keeps the root and the claims, ignores path and content type', () => {
    assert.deepEqual(
      parseRemoteHint(ITEM_ID, {
        rootTxId: ROOT_TX_ID,
        path: [ROOT_TX_ID, OTHER_ID],
        contentType: 'text/html',
        rootOffset: 1,
        rootDataOffset: 2,
      }),
      {
        rootTxId: ROOT_TX_ID,
        claimed: {
          rootOffset: 1,
          rootDataOffset: 2,
          size: undefined,
          dataSize: undefined,
        },
      },
    );
  });

  it('rejects bad claims', () => {
    for (const bad of [
      { rootOffset: -1 },
      { rootDataOffset: 1.5 },
      { size: Number.MAX_SAFE_INTEGER + 1 },
      { rootOffset: 5, rootDataOffset: 5 },
    ]) {
      assert.equal(
        parseRemoteHint(ITEM_ID, { rootTxId: ROOT_TX_ID, ...bad }),
        undefined,
      );
    }
  });
});

describe('RemoteOffsetsLookup', () => {
  it('offers no remote lookup to a request that came through another gateway', () => {
    const { lookup } = createLookup();
    assert.notEqual(lookup.forRequest(ITEM_ID, 0), undefined);
    assert.equal(lookup.forRequest(ITEM_ID, 1), undefined);
    assert.equal(lookup.forRequest(ITEM_ID, 5), undefined);
  });

  it('offers no remote lookup when disabled, and builds nothing that could fail', () => {
    const { lookup, calls } = createLookup({
      enabled: false,
      ratePerMinute: NaN,
      negativeCacheTtlMs: NaN,
      maxConcurrency: NaN,
    });
    assert.equal(lookup.forRequest(ITEM_ID, 0), undefined);
    assert.deepEqual(calls, []);
  });

  it('answers hops >= 1 and disabled exactly as without the feature', async () => {
    const { lookup, calls } = createLookup({ resolve: async () => FOUND });
    const base = {
      id: ITEM_ID,
      attributes: undefined,
      lookupLocalCdb64: async () => undefined,
      getRootArweaveLocation: async () => undefined,
    };
    const today = await resolveRootTxOffsets(base);
    assert.equal(today, undefined);
    assert.deepEqual(
      await resolveRootTxOffsets({
        ...base,
        lookupRemote: lookup.forRequest(ITEM_ID, 1),
      }),
      today,
    );
    assert.deepEqual(
      await resolveRootTxOffsets({
        ...base,
        lookupRemote: createLookup({ enabled: false }).lookup.forRequest(
          ITEM_ID,
          0,
        ),
      }),
      today,
    );
    assert.deepEqual(calls, []);
  });

  it('does not ask again for a miss within the negative cache TTL, and does after it', async () => {
    const { lookup, calls, outcomes, advance } = createLookup();
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    advance(29_000);
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.deepEqual(calls, [ITEM_ID]);
    advance(2_000);
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.deepEqual(calls, [ITEM_ID, ITEM_ID]);
    assert.deepEqual(outcomes, ['not_found', 'negative_cached', 'not_found']);
  });

  it('negative-caches a mismatch and an error', async () => {
    for (const resolve of [
      async () => ({ outcome: 'mismatch' }) as RemoteLocateOutcome,
      async () => {
        throw new Error('peer down');
      },
    ]) {
      const { lookup, calls, outcomes } = createLookup({
        resolve: async (id, signal) => {
          calls.push(id);
          void signal;
          return resolve();
        },
      });
      await lookup.lookup(ITEM_ID);
      await lookup.lookup(ITEM_ID);
      assert.equal(calls.length, 1);
      assert.equal(outcomes[1], 'negative_cached');
    }
  });

  it('coalesces concurrent lookups for one ID into one', async () => {
    const pending = deferred<RemoteLocateOutcome>();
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
    assert.deepEqual(await results, [LOCATION, LOCATION, LOCATION]);
    assert.deepEqual(calls, [ITEM_ID]);
    assert.deepEqual(outcomes.sort(), ['coalesced', 'coalesced', 'found']);
  });

  it('is a 404 without asking when the concurrency cap is reached', async () => {
    const pending = deferred<RemoteLocateOutcome>();
    const { lookup, calls, outcomes } = createLookup({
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
    assert.ok(outcomes.includes('saturated'));
    pending.resolve(NOT_FOUND);
    await first;
    // Not negative-cached: nothing was asked.
    await lookup.lookup(ITEM_ID);
    assert.deepEqual(calls, [OTHER_ID, ITEM_ID]);
  });

  it('is a 404 without asking when its rate limiter is empty, and not negative-cached', async () => {
    let tokens = 0;
    const { lookup, calls, outcomes } = createLookup({
      rateLimiter: {
        tryRemoveTokens: (n: number) => {
          if (tokens < n) return false;
          tokens -= n;
          return true;
        },
      },
    });
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.deepEqual(calls, []);
    assert.deepEqual(outcomes, ['rate_limited']);
    tokens = 1;
    await lookup.lookup(ITEM_ID);
    assert.deepEqual(calls, [ITEM_ID]);
  });

  it('builds a token bucket from ratePerMinute that empties after its burst', async () => {
    const { lookup, calls, outcomes } = createLookup({ ratePerMinute: 2 });
    await lookup.lookup(ITEM_ID);
    await lookup.lookup(OTHER_ID);
    await lookup.lookup(ROOT_TX_ID);
    assert.equal(calls.length, 2);
    assert.equal(outcomes[2], 'rate_limited');
  });

  it('gives up at the deadline, releases the slot, and negative-caches', async () => {
    const { lookup, signals, outcomes, calls } = createLookup({
      timeoutMs: 20,
      maxConcurrency: 1,
      resolve: (id, signal) => {
        calls.push(id);
        signals.push(signal);
        return new Promise(() => undefined); // never settles
      },
    });
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.equal(lookup.inFlightCount, 0);
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(outcomes, ['timeout']);
    // The slot is free for another ID; the timed-out one is cached.
    await lookup.lookup(ITEM_ID);
    assert.equal(outcomes[1], 'negative_cached');
    const next = lookup.lookup(OTHER_ID);
    assert.deepEqual(calls, [ITEM_ID, OTHER_ID]);
    await next;
  });

  it('abandons a lookup when its only client goes away, releasing the slot', async () => {
    const { lookup, signals, outcomes, calls } = createLookup({
      resolve: (id, signal) => {
        calls.push(id);
        signals.push(signal);
        return new Promise(() => undefined);
      },
    });
    const client = new AbortController();
    const pending = lookup.lookup(ITEM_ID, client.signal);
    assert.equal(lookup.inFlightCount, 1);
    client.abort();
    assert.equal(await pending, undefined);
    await tick();
    assert.equal(signals[0].aborted, true);
    assert.equal(lookup.inFlightCount, 0);
    assert.deepEqual(outcomes, ['aborted']);
    // Not negative-cached: no answer was reached.
    const again = new AbortController();
    const retry = lookup.lookup(ITEM_ID, again.signal);
    assert.equal(calls.length, 2);
    again.abort();
    await retry;
  });

  it('keeps a shared lookup going while another client still waits', async () => {
    const pending = deferred<RemoteLocateOutcome>();
    const { lookup, signals } = createLookup({
      resolve: (_id, signal) => {
        signals.push(signal);
        return pending.promise;
      },
    });
    const leaving = new AbortController();
    const first = lookup.lookup(ITEM_ID, leaving.signal);
    const second = lookup.lookup(ITEM_ID, new AbortController().signal);
    leaving.abort();
    assert.equal(await first, undefined);
    assert.equal(signals[0].aborted, false);
    pending.resolve(FOUND);
    assert.deepEqual(await second, LOCATION);
  });
});

describe('remote offsets configuration', () => {
  const load = async (env: Record<string, string>) => {
    const saved: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(env)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    try {
      return await import(`../config.js?offsets-remote=${Math.random()}`);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  it('defaults to off, peers only', async () => {
    const config = await load({});
    assert.equal(config.OFFSETS_REMOTE_LOOKUP_ENABLED, false);
    assert.deepEqual([...config.OFFSETS_REMOTE_LOOKUP_SOURCES], ['peers']);
    assert.equal(config.OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY, 8);
    assert.equal(config.OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE, 120);
    assert.equal(config.OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS, 10000);
    assert.equal(config.OFFSETS_REMOTE_NEGATIVE_CACHE_TTL_MS, 30000);
  });

  for (const [name, value] of [
    ['OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY', '0'],
    ['OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE', 'lots'],
    ['OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS', '-5'],
    ['OFFSETS_REMOTE_NEGATIVE_CACHE_TTL_MS', '1.5'],
  ]) {
    it(`fails startup on ${name}=${value}`, async () => {
      await assert.rejects(
        () => load({ [name]: value }),
        new RegExp(`${name} must be a positive integer, got: ${value}`),
      );
    });
  }

  it('fails startup on an unknown or unsafe source', async () => {
    for (const value of ['peers,graphql', 'gateways', ',']) {
      await assert.rejects(
        () => load({ OFFSETS_REMOTE_LOOKUP_SOURCES: value }),
        /OFFSETS_REMOTE_LOOKUP_SOURCES must be a comma-separated list of \[peers, turbo, cdb64-remote\]/,
      );
    }
  });

  it('accepts the listed sources', async () => {
    const config = await load({
      OFFSETS_REMOTE_LOOKUP_SOURCES: 'peers, turbo,cdb64-remote',
    });
    assert.deepEqual(
      [...config.OFFSETS_REMOTE_LOOKUP_SOURCES],
      ['peers', 'turbo', 'cdb64-remote'],
    );
  });
});
