/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { CompositeRootTxIndex } from './composite-root-tx-index.js';
import { DataItemRootIndex } from '../types.js';
import { createTestLogger } from '../../test/test-logger.js';
import * as metrics from '../metrics.js';

const log = createTestLogger({ suite: 'CompositeRootTxIndex' });

type RootTxResult = Awaited<ReturnType<DataItemRootIndex['getRootTx']>>;

// Circuit-breaker options that never trip and never time out so tests exercise
// only the composite's own control flow.
const stableBreakerOptions = {
  timeout: 5000,
  errorThresholdPercentage: 100,
  resetTimeout: 1000,
  rollingCountTimeout: 5000,
};

/**
 * Builds a `DataItemRootIndex` stub with a distinct constructor name and a call
 * counter. The composite keys its per-source circuit breakers on
 * `constructor.name`, so each stub must be uniquely named to avoid collisions.
 *
 * @param name - unique class name for the stub (drives the breaker key).
 * @param result - the value (or async factory) returned by `getRootTx`.
 */
function makeIndex(
  name: string,
  result: RootTxResult | (() => Promise<RootTxResult>),
): DataItemRootIndex & { calls: number } {
  const holder = {
    [name]: class {
      calls = 0;
      async getRootTx(): Promise<RootTxResult> {
        this.calls++;
        return typeof result === 'function' ? result() : result;
      }
    },
  };
  return new holder[name]() as DataItemRootIndex & { calls: number };
}

const ID = 'a'.repeat(43); // stand-in data item / tx id

describe('CompositeRootTxIndex', () => {
  it('short-circuits on complete offsets without probing later sources', async () => {
    const first = makeIndex('TurboRootTxIndex', {
      rootTxId: 'root-1',
      rootOffset: 10,
      rootDataOffset: 20,
      size: 100,
      dataSize: 90,
    });
    const second = makeIndex('GraphQLRootTxIndex', { rootTxId: 'should-not' });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [first, second],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID);
    assert.equal(result?.rootTxId, 'root-1');
    assert.equal(first.calls, 1);
    assert.equal(second.calls, 0, 'later source must not be probed');
  });

  it('short-circuits on a CDB-style result (offsets but no size)', async () => {
    // This is the regression this change targets: prior to the fix a size-less
    // offset result did not satisfy the gate, so GraphQL was probed anyway.
    const cdb = makeIndex('Cdb64RootTxIndex', {
      rootTxId: 'root-2',
      rootOffset: 10,
      rootDataOffset: 20,
    });
    const graphql = makeIndex('GraphQLRootTxIndex', {
      rootTxId: 'root-2',
      dataSize: 90,
    });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [cdb, graphql],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID);
    assert.equal(result?.rootTxId, 'root-2');
    assert.equal(result?.rootOffset, 10);
    assert.equal(
      graphql.calls,
      0,
      'GraphQL must not be probed after a CDB hit',
    );
  });

  it('labels a CDB-style hit as having offsets', async () => {
    // A CDB64 index answers with both offsets and, when it recorded it, the
    // item size, but never dataSize. The label once required all four, so
    // every index hit was counted as having no offsets at all.
    const found = async (labels: Record<string, string>) =>
      (await metrics.rootTxLookupTotal.get()).values
        .filter(
          (v) =>
            v.labels.source === 'cdb64' &&
            v.labels.status === 'found' &&
            Object.entries(labels).every(
              ([k, want]) => (v.labels as Record<string, unknown>)[k] === want,
            ),
        )
        .reduce((sum, v) => sum + v.value, 0);
    const withOffsets = await found({ has_offsets: 'true', has_size: 'true' });
    const without = await found({ has_offsets: 'false' });

    const cdb = makeIndex('Cdb64RootTxIndex', {
      rootTxId: 'root-3',
      rootOffset: 10,
      rootDataOffset: 20,
      size: 120,
    });
    await new CompositeRootTxIndex({
      log,
      indexes: [cdb],
      circuitBreakerOptions: stableBreakerOptions,
    }).getRootTx(ID);

    assert.equal(
      await found({ has_offsets: 'true', has_size: 'true' }),
      withOffsets + 1,
    );
    assert.equal(await found({ has_offsets: 'false' }), without);
  });

  it('labels offsets and size separately', async () => {
    // An index built without item sizes still carries both offsets; one
    // with neither is a bare root lookup.
    const count = async (source: string, labels: Record<string, string>) =>
      (await metrics.rootTxLookupTotal.get()).values
        .filter(
          (v) =>
            v.labels.source === source &&
            v.labels.status === 'found' &&
            Object.entries(labels).every(
              ([k, want]) => (v.labels as Record<string, unknown>)[k] === want,
            ),
        )
        .reduce((sum, v) => sum + v.value, 0);

    const offsetsOnly = { has_offsets: 'true', has_size: 'false' };
    const neither = { has_offsets: 'false', has_size: 'false' };
    const beforeOffsets = await count('cdb64', offsetsOnly);
    const beforeNeither = await count('graphql', neither);

    await new CompositeRootTxIndex({
      log,
      indexes: [
        makeIndex('Cdb64RootTxIndex', {
          rootTxId: 'root-4',
          rootOffset: 0,
          rootDataOffset: 0,
        }),
      ],
      circuitBreakerOptions: stableBreakerOptions,
    }).getRootTx(ID);
    await new CompositeRootTxIndex({
      log,
      indexes: [makeIndex('GraphQLRootTxIndex', { rootTxId: 'root-5' })],
      circuitBreakerOptions: stableBreakerOptions,
    }).getRootTx(ID);

    // An offset of 0 is the first item in a bundle, not a missing value.
    assert.equal(await count('cdb64', offsetsOnly), beforeOffsets + 1);
    assert.equal(await count('graphql', neither), beforeNeither + 1);
  });

  it('short-circuits on a definitive L1 root (rootTxId === id)', async () => {
    const db = makeIndex('StandaloneSqlite', { rootTxId: ID });
    const graphql = makeIndex('GraphQLRootTxIndex', { rootTxId: ID });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, graphql],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID);
    assert.equal(result?.rootTxId, ID);
    assert.equal(graphql.calls, 0, 'L1 root is authoritative; stop probing');
  });

  it('short-circuits on a path-only result', async () => {
    const cdb = makeIndex('Cdb64RootTxIndex', {
      rootTxId: 'root-3',
      path: ['root-3', 'parent-3'],
    });
    const graphql = makeIndex('GraphQLRootTxIndex', { rootTxId: 'root-3' });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [cdb, graphql],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID);
    assert.deepEqual(result?.path, ['root-3', 'parent-3']);
    assert.equal(graphql.calls, 0);
  });

  it('keeps probing past a bare rootTxId and prefers a later actionable result', async () => {
    // db returns a thin result (nested item, no path/offsets) -> not actionable.
    const db = makeIndex('StandaloneSqlite', { rootTxId: 'root-4' });
    const cdb = makeIndex('Cdb64RootTxIndex', {
      rootTxId: 'root-4',
      rootOffset: 5,
      rootDataOffset: 15,
    });
    const graphql = makeIndex('GraphQLRootTxIndex', { rootTxId: 'root-4' });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, cdb, graphql],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID);
    assert.equal(db.calls, 1);
    assert.equal(cdb.calls, 1);
    assert.equal(result?.rootOffset, 5, 'should return the richer CDB result');
    assert.equal(graphql.calls, 0, 'CDB was actionable; GraphQL not probed');
  });

  it('returns the saved fallback when no source is actionable', async () => {
    const db = makeIndex('StandaloneSqlite', { rootTxId: 'root-5' }); // bare
    const graphql = makeIndex('GraphQLRootTxIndex', undefined); // miss

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, graphql],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID);
    assert.equal(
      result?.rootTxId,
      'root-5',
      'bare rootTxId returned as fallback',
    );
    assert.equal(db.calls, 1);
    assert.equal(graphql.calls, 1, 'no actionable hit; full chain is probed');
  });

  it('returns undefined when every source misses', async () => {
    const db = makeIndex('StandaloneSqlite', undefined);
    const cdb = makeIndex('Cdb64RootTxIndex', undefined);

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, cdb],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID);
    assert.equal(result, undefined);
  });

  it('opts.accept short-circuits on a bare rootTxId the default would reject', async () => {
    // db misses; cdb returns a bare rootTxId (no path/offsets, not an L1 root).
    // Default acceptance would keep probing GraphQL; a rootTxId-only predicate
    // stops at cdb.
    const db = makeIndex('StandaloneSqlite', undefined);
    const cdb = makeIndex('Cdb64RootTxIndex', { rootTxId: 'root-6' });
    const graphql = makeIndex('GraphQLRootTxIndex', {
      rootTxId: 'root-6',
      path: ['root-6', 'parent-6'],
    });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, cdb, graphql],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID, {
      accept: (r) => r.rootTxId !== undefined,
    });
    assert.equal(result?.rootTxId, 'root-6');
    assert.equal(cdb.calls, 1);
    assert.equal(
      graphql.calls,
      0,
      'predicate satisfied at cdb; GraphQL skipped',
    );
  });

  it('opts.accept returning false keeps probing until satisfied', async () => {
    // A stricter predicate (require a path) rejects the bare db/cdb results and
    // forces the search to reach GraphQL, which supplies the path.
    const db = makeIndex('StandaloneSqlite', { rootTxId: 'root-7' });
    const cdb = makeIndex('Cdb64RootTxIndex', { rootTxId: 'root-7' });
    const graphql = makeIndex('GraphQLRootTxIndex', {
      rootTxId: 'root-7',
      path: ['root-7', 'parent-7'],
    });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, cdb, graphql],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID, {
      accept: (r) => (r.path?.length ?? 0) > 0,
    });
    assert.deepEqual(result?.path, ['root-7', 'parent-7']);
    assert.equal(db.calls, 1);
    assert.equal(cdb.calls, 1);
    assert.equal(graphql.calls, 1);
  });

  it('opts.accept falls back to the first result when nothing is accepted', async () => {
    // No source satisfies the predicate -> the saved fallback (first result) is
    // returned, matching default fallback semantics.
    const db = makeIndex('StandaloneSqlite', { rootTxId: 'root-8' });
    const cdb = makeIndex('Cdb64RootTxIndex', { rootTxId: 'root-8' });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, cdb],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID, {
      accept: (r) => (r.path?.length ?? 0) > 0,
    });
    assert.equal(result?.rootTxId, 'root-8');
    assert.equal(db.calls, 1);
    assert.equal(cdb.calls, 1);
  });

  it('propagates exceptions from opts.accept instead of swallowing them as a source error', async () => {
    const db = makeIndex('StandaloneSqlite', { rootTxId: 'root-9' });
    const cdb = makeIndex('Cdb64RootTxIndex', { rootTxId: 'root-9' });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, cdb],
      circuitBreakerOptions: stableBreakerOptions,
    });

    await assert.rejects(
      () =>
        composite.getRootTx(ID, {
          accept: () => {
            throw new Error('predicate boom');
          },
        }),
      /predicate boom/,
    );
    // The predicate throws on db's result; the error must surface immediately,
    // not be misattributed to db and cause cdb to be probed as a fallback.
    assert.equal(db.calls, 1);
    assert.equal(cdb.calls, 0);
  });

  it('opts.sources skips unlisted indexes without firing their breakers', async () => {
    const db = makeIndex('StandaloneSqlite', async () => {
      throw new Error('must not be probed');
    });
    const graphql = makeIndex('GraphQLRootTxIndex', {
      rootTxId: 'root-g',
      rootOffset: 1,
      rootDataOffset: 2,
    });
    const peers = makeIndex('PeersRootTxIndex', {
      rootTxId: 'root-p',
      rootOffset: 10,
      rootDataOffset: 20,
    });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db, graphql, peers],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID, {
      sources: new Set(['peers', 'turbo', 'cdb64-remote']),
    });
    assert.equal(result?.rootTxId, 'root-p');
    assert.equal(db.calls, 0);
    assert.equal(graphql.calls, 0);
    assert.equal(peers.calls, 1);
    const breakers = (composite as any).circuitBreakers;
    assert.equal(breakers.get('StandaloneSqlite').stats.fires, 0);
    assert.equal(breakers.get('GraphQLRootTxIndex').stats.fires, 0);
    assert.equal(breakers.get('PeersRootTxIndex').stats.fires, 1);
  });

  it('opts.sources combines with opts.accept', async () => {
    const turbo = makeIndex('TurboRootTxIndex', { rootTxId: 'root-t' });
    const graphql = makeIndex('GraphQLRootTxIndex', {
      rootTxId: 'root-g',
      rootOffset: 1,
      rootDataOffset: 2,
    });
    const peers = makeIndex('PeersRootTxIndex', {
      rootTxId: 'root-p',
      rootOffset: 10,
      rootDataOffset: 20,
    });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [turbo, graphql, peers],
      circuitBreakerOptions: stableBreakerOptions,
    });

    const result = await composite.getRootTx(ID, {
      sources: new Set(['peers', 'turbo']),
      accept: (r) =>
        r.rootOffset !== undefined && r.rootDataOffset !== undefined,
    });
    // turbo's bare root is not accepted, graphql is not asked, peers answers.
    assert.equal(result?.rootTxId, 'root-p');
    assert.equal(turbo.calls, 1);
    assert.equal(graphql.calls, 0);
    assert.equal(peers.calls, 1);
  });

  it('opts.signal is passed to the indexes, and an aborted one stops the lookup', async () => {
    const seen: unknown[] = [];
    const holder = {
      PeersRootTxIndex: class {
        async getRootTx(...args: unknown[]) {
          seen.push(args);
          return undefined;
        }
      },
    };
    const peers = new holder.PeersRootTxIndex() as unknown as DataItemRootIndex;
    const composite = new CompositeRootTxIndex({
      log,
      indexes: [peers],
      circuitBreakerOptions: stableBreakerOptions,
    });

    await composite.getRootTx(ID);
    const controller = new AbortController();
    await composite.getRootTx(ID, { signal: controller.signal });
    assert.deepEqual(seen, [[ID], [ID, { signal: controller.signal }]]);

    controller.abort();
    await assert.rejects(() =>
      composite.getRootTx(ID, { signal: controller.signal }),
    );
    assert.equal(seen.length, 2);
  });

  it("breakerNamePrefix keeps a second composite's breaker metrics apart", async () => {
    const makePeers = () =>
      makeIndex('PeersRootTxIndex', undefined) as DataItemRootIndex;
    const dataPath = new CompositeRootTxIndex({
      log,
      indexes: [makePeers()],
      circuitBreakerOptions: stableBreakerOptions,
    });
    const hints = new CompositeRootTxIndex({
      log,
      breakerNamePrefix: 'offsets-hint-',
      indexes: [makePeers()],
      circuitBreakerOptions: stableBreakerOptions,
    });
    const stateOf = async (breaker: string) =>
      (await metrics.circuitBreakerState.get()).values.find(
        (v) => v.labels.breaker === breaker,
      )?.value;

    const dataBreaker = (dataPath as any).circuitBreakers.get(
      'PeersRootTxIndex',
    );
    const hintBreaker = (hints as any).circuitBreakers.get('PeersRootTxIndex');
    assert.equal(dataBreaker.name, 'PeersRootTxIndex');
    assert.equal(hintBreaker.name, 'offsets-hint-PeersRootTxIndex');

    const before = await stateOf('peers-root-tx-index');
    hintBreaker.open();
    assert.equal(await stateOf('offsets-hint-peers-root-tx-index'), 1);
    assert.equal(await stateOf('peers-root-tx-index'), before);
    hintBreaker.close();
    assert.equal(await stateOf('offsets-hint-peers-root-tx-index'), 0);
    assert.equal(await stateOf('peers-root-tx-index'), before);
  });

  it('opts.sources with no listed index resolves nothing', async () => {
    const db = makeIndex('StandaloneSqlite', { rootTxId: 'root-d' });

    const composite = new CompositeRootTxIndex({
      log,
      indexes: [db],
      circuitBreakerOptions: stableBreakerOptions,
    });

    assert.equal(
      await composite.getRootTx(ID, { sources: new Set(['peers']) }),
      undefined,
    );
    assert.equal(db.calls, 0);
  });
});

describe('CompositeRootTxIndex source naming', () => {
  // The `source` label on root_tx_lookup_* is derived from the index's class
  // name via SOURCE_NAME_MAP, falling back to `className.toLowerCase()`. A
  // missing entry is silent — the source still reports, just under a long
  // machine name that disagrees with the short name its own cache metrics use
  // (root_tx_cache_hit_total{source=...}). Dashboards then split across two
  // spellings of the same source.
  const sourceNameMap = (CompositeRootTxIndex as any)[
    'SOURCE_NAME_MAP'
  ] as Record<string, string>;

  it('maps PeersRootTxIndex to the short "peers" label', () => {
    assert.equal(sourceNameMap['PeersRootTxIndex'], 'peers');
  });

  it('labels cdb as cdb64 whether or not it is split, and cdb-remote apart', () => {
    assert.equal(sourceNameMap['Cdb64RootTxIndex'], 'cdb64');
    assert.equal(sourceNameMap['Cdb64LocalRootTxIndex'], 'cdb64');
    assert.equal(sourceNameMap['Cdb64RemoteRootTxIndex'], 'cdb64-remote');
  });

  it('never lets a mapped source fall through to the lowercased class name', () => {
    for (const [className, sourceName] of Object.entries(sourceNameMap)) {
      assert.notEqual(
        sourceName,
        className.toLowerCase(),
        `${className} maps to its own lowercased class name, which is what an ` +
          'absent entry produces — the mapping is not doing anything',
      );
    }
  });
});
