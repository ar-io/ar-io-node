/**
 * AR.IO Gateway
 * Copyright (C) 2022-2025 Permanent Data Solutions, Inc. All Rights Reserved.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { strict as assert } from 'node:assert';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { before, describe, it } from 'node:test';
import express from 'express';
import request from 'supertest';
import {
  DataItem,
  ArweaveSigner,
  SIG_CONFIG,
  SolanaSigner,
  createData,
} from '@dha-team/arbundles';
// @ts-expect-error bs58 v4 has no type declarations
import bs58 from 'bs58';

import {
  locateFromRemoteHint,
  offsetsNotFoundNoStore,
  offsetsRequestHops,
  parseRemoteHint,
  RemoteLocateOutcome,
  RemoteOffsetsLookup,
  RemoteOffsetsOutcome,
} from './ar-io-offsets-remote.js';
import {
  IndexedRemoteLocation,
  resolveRootTxOffsets,
  sendRootTxOffsets,
  sendRootTxOffsetsNotFound,
} from './ar-io-offsets-builder.js';
import {
  VerifiedItemLocator,
  parseHeaderBytes,
} from '../data/verified-item-locator.js';
import {
  ContiguousData,
  ContiguousDataSource,
  Region,
  RootTxLookupResult,
} from '../types.js';
import { createTestLogger } from '../../test/test-logger.js';

const log = createTestLogger({ suite: 'ar-io-offsets-remote' });

/** A canonical ID's alias: same 32 bytes, non-zero padding bits. */
const aliasOf = (id: string) => {
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return id.slice(0, 42) + alphabet[alphabet.indexOf(id[42]) + 1];
};

/** 32-byte little-endian integer, as ANS-104 bundle tables store them. */
const le32 = (n: number) => {
  const out = Buffer.alloc(32);
  let v = n;
  for (let i = 0; i < 32 && v > 0; i++) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  return out;
};

/**
 * Raw ANS-104 bundle bytes from table entries. The table's IDs are whatever
 * the caller says, as an attacker's would be.
 */
const rawBundle = (entries: { id: string; bytes: Buffer }[]) =>
  Buffer.concat([
    le32(entries.length),
    ...entries.flatMap((e) => [
      le32(e.bytes.length),
      Buffer.from(e.id, 'base64url'),
    ]),
    ...entries.map((e) => e.bytes),
  ]);

const headerOf = (d: DataItem) =>
  d.getRaw().subarray(0, d.getRaw().length - d.rawData.length);

/**
 * Production code over real signed ANS-104 bytes: the real
 * VerifiedItemLocator, the real header parser (Ans104OffsetSource) and real
 * signature verification, reading in-memory roots the way chunk retrieval
 * reads an L1 transaction. Only the hint (the network side) is supplied.
 */
describe('remote offsets over real bundle bytes', () => {
  let signer: SolanaSigner;
  const sign = async (data: string | Buffer, bundle = false) => {
    const item = createData(data, signer, {
      tags: bundle
        ? [
            { name: 'Bundle-Format', value: 'binary' },
            { name: 'Bundle-Version', value: '2.0.0' },
          ]
        : [{ name: 'Content-Type', value: 'text/plain' }],
    });
    await item.sign(signer);
    return item;
  };
  const entry = (d: DataItem) => ({ id: d.id, bytes: d.getRaw() });

  const roots = new Map<string, Buffer>();
  const newRoot = (bytes: Buffer) => {
    const id = randomBytes(32).toString('base64url');
    roots.set(id, bytes);
    return id;
  };
  let reads = 0;
  let readDelayMs = 0;
  let largestRead = 0;
  /** Roots whose reads come back a byte short. */
  const shortRoots = new Set<string>();
  /** `root:offset` reads that fail, as a chunk retrieval can. */
  const failingReads = new Set<string>();
  const chain: ContiguousDataSource = {
    async getData({
      id,
      region,
      signal,
    }: {
      id: string;
      region?: Region;
      signal?: AbortSignal;
    }): Promise<ContiguousData> {
      signal?.throwIfAborted();
      reads++;
      if (readDelayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, readDelayMs);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason);
          });
        });
      }
      if (failingReads.has(`${id}:${region?.offset ?? 0}`)) {
        throw new Error('Request failed with status code 503');
      }
      const bytes = roots.get(id);
      if (bytes === undefined) {
        throw new Error(`Request failed with status code 404 (${id})`);
      }
      const start = region?.offset ?? 0;
      const end =
        region?.size !== undefined ? start + region.size : bytes.length;
      if (end > bytes.length) {
        throw new Error('Read past the end of the root');
      }
      largestRead = Math.max(largestRead, end - start);
      const slice = bytes.subarray(
        start,
        shortRoots.has(id) ? Math.max(start, end - 1) : end,
      );
      return {
        stream: Readable.from([slice]),
        size: slice.length,
        verified: true,
        trusted: true,
        cached: false,
      };
    },
  };
  let decoys = 0;
  type LocatorOptions = {
    verifyMaxBytes?: number;
    maxCandidates?: number;
    maxHeaderReads?: number;
    maxBundleItems?: number;
  };
  let headerReads = 0;
  const locatorWith = ({
    verifyMaxBytes = 104857600,
    // Default production cap is 10 MiB; tests size items themselves.
    ...limits
  }: LocatorOptions = {}) =>
    new VerifiedItemLocator({
      log,
      dataSource: chain,
      parseHeader: (bytes, size) => {
        headerReads++;
        return parseHeaderBytes(bytes, size);
      },
      verifyMaxBytes,
      ...limits,
      onDecoySkipped: () => {
        decoys++;
      },
    });
  const locate = (
    id: string,
    hint: RootTxLookupResult | undefined,
    {
      rootDataSize,
      ...limits
    }: LocatorOptions & { rootDataSize?: number } = {},
  ) => {
    const locator = locatorWith(limits);
    return locateFromRemoteHint({
      id,
      lookupHint: async () => hint,
      locate: (args) =>
        locator.locate({
          ...args,
          rootDataSize: rootDataSize ?? roots.get(args.rootTxId)?.length ?? 0,
        }),
      signal: new AbortController().signal,
      log,
    });
  };

  let a: DataItem;
  let b: DataItem;
  let victim: DataItem;
  let nested: DataItem;
  let n1: DataItem;
  let honest: string;
  const at: Record<string, { itemOffset: number; dataOffset: number }> = {};

  before(async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const seed = privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .subarray(-32);
    const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    signer = new SolanaSigner(bs58.encode(Buffer.concat([seed, pub])));

    victim = await sign('the victim item');
    a = await sign('item a');
    // B carries a byte copy of VICTIM in its payload.
    b = await sign(victim.getRaw());
    n1 = await sign('nested one');
    const n2 = await sign('nested two');
    nested = await sign(rawBundle([entry(n1), entry(n2)]), true);
    const bytes = rawBundle([entry(a), entry(b), entry(nested)]);
    honest = newRoot(bytes);

    const first = 32 + 64 * 3;
    const place = (name: string, d: DataItem, itemOffset: number) => {
      at[name] = {
        itemOffset,
        dataOffset: itemOffset + headerOf(d).length,
      };
    };
    place('a', a, first);
    place('b', b, first + a.getRaw().length);
    place('nested', nested, at.b.itemOffset + b.getRaw().length);
    place('n1', n1, at.nested.dataOffset + 32 + 64 * 2);
    place('forged', victim, at.b.dataOffset);
    assert.deepEqual(
      bytes.subarray(at.n1.dataOffset, at.n1.dataOffset + n1.rawData.length),
      Buffer.from('nested one'),
    );
  });

  const found = (
    root: string,
    d: DataItem,
    where: { itemOffset: number; dataOffset: number },
    path: string[] | undefined,
  ) => ({
    outcome: 'found',
    location: {
      rootTxId: root,
      path,
      rootOffset: where.itemOffset,
      rootDataOffset: where.dataOffset,
      size: d.getRaw().length,
      dataSize: d.rawData.length,
    },
  });

  it('answers a correct hint with the authenticated location', async () => {
    assert.deepEqual(
      await locate(a.id, {
        rootTxId: honest,
        rootOffset: at.a.itemOffset,
        rootDataOffset: at.a.dataOffset,
        size: a.getRaw().length,
        dataSize: a.rawData.length,
        contentType: 'text/html',
      }),
      found(honest, a, at.a, [honest]),
    );
    assert.deepEqual(
      await locate(a.id, { rootTxId: honest }),
      found(honest, a, at.a, [honest]),
    );
  });

  it("answers a nested item with the path the walk took, never the hint's", async () => {
    // Nested: no path (its intermediate IDs are not authenticated).
    const expected = found(honest, n1, at.n1, undefined);
    assert.deepEqual(
      await locate(n1.id, {
        rootTxId: honest,
        path: [honest, a.id],
        rootOffset: at.n1.itemOffset,
        rootDataOffset: at.n1.dataOffset,
      }),
      expected,
    );
    assert.deepEqual(await locate(n1.id, { rootTxId: honest }), expected);
  });

  it("answers a nested bundle's own ID with an offsets hint as the bundle item itself", async () => {
    assert.deepEqual(
      await locate(nested.id, {
        rootTxId: honest,
        rootOffset: at.nested.itemOffset,
        rootDataOffset: at.nested.dataOffset,
      }),
      found(honest, nested, at.nested, [honest]),
    );
  });

  it('flags a hint whose offsets or sizes disagree with the index', async () => {
    for (const hint of [
      { rootOffset: at.a.itemOffset + 1, rootDataOffset: at.a.dataOffset },
      {
        rootOffset: at.a.itemOffset,
        rootDataOffset: at.a.dataOffset,
        size: a.getRaw().length + 5,
      },
      { rootOffset: at.n1.itemOffset, rootDataOffset: at.n1.dataOffset },
    ]) {
      assert.deepEqual(await locate(a.id, { rootTxId: honest, ...hint }), {
        outcome: 'mismatch',
      });
    }
  });

  it("never answers a forged header inside another item's payload", async () => {
    assert.deepEqual(
      await locate(victim.id, {
        rootTxId: honest,
        rootOffset: at.forged.itemOffset,
        rootDataOffset: at.forged.dataOffset,
      }),
      { outcome: 'mismatch' },
    );
    assert.deepEqual(await locate(victim.id, { rootTxId: honest }), {
      outcome: 'not_found',
    });
  });

  it('PoC 1: a table listing the victim with its copied header and another payload is a 404', async () => {
    const forgedItem = Buffer.concat([
      headerOf(victim),
      Buffer.from('a different, longer payload than the victim signed'),
    ]);
    const attacker = newRoot(
      rawBundle([entry(a), { id: victim.id, bytes: forgedItem }]),
    );
    const before = decoys;
    assert.deepEqual(await locate(victim.id, { rootTxId: attacker }), {
      outcome: 'not_found',
    });
    assert.equal(decoys - before, 1, 'the forged entry was a skipped decoy');
  });

  it('PoC 2 (top level): an honest root answers the real location past an earlier decoy entry', async () => {
    const forgedItem = Buffer.concat([headerOf(victim), Buffer.from('decoy')]);
    const bytes = rawBundle([
      { id: victim.id, bytes: forgedItem },
      entry(victim),
    ]);
    const root = newRoot(bytes);
    const itemOffset = 32 + 64 * 2 + forgedItem.length;
    const before = decoys;
    assert.deepEqual(
      await locate(victim.id, { rootTxId: root }),
      found(
        root,
        victim,
        { itemOffset, dataOffset: itemOffset + headerOf(victim).length },
        [root],
      ),
    );
    assert.equal(decoys - before, 1);
  });

  it('PoC 2: an honest root answers the real location past an earlier nested decoy', async () => {
    const forgedItem = Buffer.concat([headerOf(victim), Buffer.from('decoy')]);
    const decoyBundle = await sign(
      rawBundle([{ id: victim.id, bytes: forgedItem }]),
      true,
    );
    const bytes = rawBundle([entry(decoyBundle), entry(victim)]);
    const root = newRoot(bytes);
    const itemOffset = 32 + 64 * 2 + decoyBundle.getRaw().length;
    const before = decoys;
    assert.deepEqual(
      await locate(victim.id, { rootTxId: root }),
      found(
        root,
        victim,
        { itemOffset, dataOffset: itemOffset + headerOf(victim).length },
        [root],
      ),
    );
    // The root's own table names the item, so the nested decoy is never read.
    assert.equal(decoys - before, 0);
  });

  it('walks two nested bundles listed under the same table ID (visited is by offset)', async () => {
    const forgedItem = Buffer.concat([headerOf(victim), Buffer.from('decoy')]);
    const decoyBundle = await sign(
      rawBundle([{ id: victim.id, bytes: forgedItem }]),
      true,
    );
    const realBundle = await sign(rawBundle([entry(victim)]), true);
    // Both nested bundles are listed under the real bundle's ID.
    const bytes = rawBundle([
      { id: realBundle.id, bytes: decoyBundle.getRaw() },
      entry(realBundle),
    ]);
    const root = newRoot(bytes);
    const realStart = 32 + 64 * 2 + decoyBundle.getRaw().length;
    const itemOffset = realStart + headerOf(realBundle).length + 32 + 64;
    assert.deepEqual(
      await locate(victim.id, { rootTxId: root }),
      found(
        root,
        victim,
        { itemOffset, dataOffset: itemOffset + headerOf(victim).length },
        undefined,
      ),
    );
  });

  it('is a 404 when the table overruns its bundle or the root', async () => {
    const inflated = rawBundle([entry(a)]);
    le32(a.getRaw().length + 1000).copy(inflated, 32);
    assert.deepEqual(await locate(a.id, { rootTxId: newRoot(inflated) }), {
      outcome: 'invalid_index',
    });
    // The root's data size (from the chain) is smaller than the table says.
    assert.deepEqual(
      await locate(a.id, { rootTxId: honest }, { rootDataSize: 500 }),
      { outcome: 'invalid_index' },
    );
  });

  it('is a 404 for an item larger than the verification cap', async () => {
    assert.deepEqual(
      await locate(a.id, { rootTxId: honest }, { verifyMaxBytes: 10 }),
      { outcome: 'too_large' },
    );
  });

  it('is a 404 for a signature type with no verifier', async () => {
    const type = 101;
    const { sigLength, pubLength } = (SIG_CONFIG as any)[type];
    const signature = randomBytes(sigLength);
    const item = Buffer.concat([
      Buffer.from([type & 0xff, type >> 8]),
      signature,
      randomBytes(pubLength),
      Buffer.from([0, 0]),
      Buffer.alloc(16),
      Buffer.from('payload'),
    ]);
    const id = createHash('sha256').update(signature).digest('base64url');
    const root = newRoot(rawBundle([{ id, bytes: item }]));
    assert.deepEqual(await locate(id, { rootTxId: root }), {
      outcome: 'unverifiable',
    });
  });

  it('rejects non-canonical IDs and the item as its own root', async () => {
    assert.deepEqual(await locate(a.id, { rootTxId: aliasOf(honest) }), {
      outcome: 'invalid_hint',
    });
    assert.deepEqual(await locate(aliasOf(a.id), { rootTxId: honest }), {
      outcome: 'invalid_hint',
    });
    assert.deepEqual(await locate(a.id, { rootTxId: a.id }), {
      outcome: 'invalid_hint',
    });
    assert.deepEqual(await locate(a.id, undefined), { outcome: 'no_hint' });
  });

  it('throws when the hinted root cannot be read', async () => {
    await assert.rejects(() =>
      locate(
        a.id,
        { rootTxId: randomBytes(32).toString('base64url') },
        { rootDataSize: 1000 },
      ),
    );
  });

  it('answers an item with an empty payload from a correct offsets hint', async () => {
    const empty = await sign('');
    assert.equal(empty.rawData.length, 0);
    const top = newRoot(rawBundle([entry(a), entry(empty)]));
    const itemOffset = 32 + 64 * 2 + a.getRaw().length;
    const where = {
      itemOffset,
      dataOffset: itemOffset + headerOf(empty).length,
    };
    assert.deepEqual(
      await locate(empty.id, {
        rootTxId: top,
        rootOffset: where.itemOffset,
        rootDataOffset: where.dataOffset,
        size: empty.getRaw().length,
        dataSize: 0,
      }),
      found(top, empty, where, [top]),
    );

    // Nested, last in its bundle, which is last in the root: the payload
    // offset is the end of the item, of its bundle and of the root.
    const inner = await sign(rawBundle([entry(n1), entry(empty)]), true);
    const root = newRoot(rawBundle([entry(a), entry(inner)]));
    const innerStart = 32 + 64 * 2 + a.getRaw().length;
    const emptyStart =
      innerStart + headerOf(inner).length + 32 + 64 * 2 + n1.getRaw().length;
    const nestedWhere = {
      itemOffset: emptyStart,
      dataOffset: emptyStart + headerOf(empty).length,
    };
    assert.equal(nestedWhere.dataOffset, roots.get(root)!.length);
    assert.deepEqual(
      await locate(empty.id, {
        rootTxId: root,
        rootOffset: nestedWhere.itemOffset,
        rootDataOffset: nestedWhere.dataOffset,
      }),
      found(root, empty, nestedWhere, undefined),
    );
  });

  it('finds a root-only hinted item past 300 fillers by table ID, reading no filler header', async () => {
    const fillers = await Promise.all(
      Array.from({ length: 300 }, (_, i) => sign(`filler ${i}`)),
    );
    const root = newRoot(rawBundle([...fillers.map(entry), entry(victim)]));
    const itemOffset =
      32 + 64 * 301 + fillers.reduce((sum, f) => sum + f.getRaw().length, 0);
    const before = headerReads;
    assert.deepEqual(
      await locate(victim.id, { rootTxId: root }),
      found(
        root,
        victim,
        { itemOffset, dataOffset: itemOffset + headerOf(victim).length },
        [root],
      ),
    );
    assert.equal(headerReads - before, 1, "only the candidate's header");
  });

  it('does not read a table over the entry cap', async () => {
    const huge = Buffer.alloc(32 + 64);
    le32(200_000).copy(huge, 0);
    const root = newRoot(huge);
    const before = reads;
    assert.deepEqual(
      await locate(a.id, { rootTxId: root }, { rootDataSize: 1e12 }),
      { outcome: 'walk_limit' },
    );
    assert.equal(reads - before, 1, 'only the count was read');
  });

  it('reads a large table in bounded slices and stops at the deadline', async () => {
    const count = 90_000;
    const bytes = Buffer.alloc(32 + 64 * count);
    le32(count).copy(bytes, 0);
    for (let i = 0; i < count; i++) {
      randomBytes(32).copy(bytes, 32 + 64 * i + 32);
    }
    const root = newRoot(bytes);
    largestRead = 0;
    const missing = randomBytes(32).toString('base64url');
    assert.deepEqual(await locate(missing, { rootTxId: root }), {
      outcome: 'not_found',
    });
    assert.ok(largestRead <= 64 * 4096, `largest read ${largestRead}`);

    const locator = locatorWith();
    const lookup = new RemoteOffsetsLookup({
      enabled: true,
      maxConcurrency: 1,
      negativeCacheTtlMs: 30_000,
      timeoutMs: 60,
      ratePerMinute: 120,
      resolve: (id, signal) =>
        locateFromRemoteHint({
          id,
          signal,
          lookupHint: async () => ({ rootTxId: root }),
          locate: (args) =>
            locator.locate({ ...args, rootDataSize: bytes.length }),
        }),
    });
    readDelayMs = 20;
    try {
      const started = Date.now();
      const readsBefore = reads;
      assert.equal(
        await lookup.lookup(randomBytes(32).toString('base64url')),
        undefined,
      );
      assert.ok(Date.now() - started < 1000, 'aborted promptly');
      // The walk stops on the signal, so its slot is free once it settles.
      await tick();
      assert.equal(lookup.inFlightCount, 0);
      const readsAtDeadline = reads;
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(reads, readsAtDeadline);
      assert.ok(readsAtDeadline - readsBefore < Math.ceil(count / 4096));
    } finally {
      readDelayMs = 0;
    }
  });

  it('verifies an RSA (Arweave, type 1) item', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 4096,
      publicExponent: 65537,
    });
    const jwk = privateKey.export({ format: 'jwk' }) as any;
    const rsa = new ArweaveSigner(jwk);
    const item = createData('signed with RSA', rsa);
    await item.sign(rsa);
    assert.equal(item.signatureType, 1);
    const root = newRoot(rawBundle([entry(a), entry(item)]));
    const itemOffset = 32 + 64 * 2 + a.getRaw().length;
    assert.deepEqual(
      await locate(item.id, { rootTxId: root }),
      found(
        root,
        item,
        { itemOffset, dataOffset: itemOffset + headerOf(item).length },
        [root],
      ),
    );
    // And the Ed25519 items above went through the native verifier (type 2).
    assert.equal(a.signatureType, 2);
  });

  it('counts a signature type the header parser does not know as unverifiable', async () => {
    const item = Buffer.concat([
      Buffer.from([0xe7, 0x03]), // type 999
      randomBytes(200),
    ]);
    const id = randomBytes(32).toString('base64url');
    const root = newRoot(rawBundle([{ id, bytes: item }]));
    assert.deepEqual(await locate(id, { rootTxId: root }), {
      outcome: 'unverifiable',
    });
  });

  it('stops at the candidate and header-read limits', async () => {
    const forgedItem = Buffer.concat([headerOf(victim), Buffer.from('x')]);
    const twoDecoys = newRoot(
      rawBundle([
        { id: victim.id, bytes: forgedItem },
        { id: victim.id, bytes: forgedItem },
      ]),
    );
    assert.deepEqual(
      await locate(victim.id, { rootTxId: twoDecoys }, { maxCandidates: 1 }),
      { outcome: 'walk_limit' },
    );

    const first = await sign(rawBundle([entry(a)]), true);
    const second = await sign(rawBundle([entry(victim)]), true);
    const root = newRoot(rawBundle([entry(first), entry(second)]));
    assert.deepEqual(
      await locate(victim.id, { rootTxId: root }, { maxHeaderReads: 1 }),
      { outcome: 'walk_limit' },
    );
    assert.equal(
      (await locate(victim.id, { rootTxId: root })).outcome,
      'found',
    );
  });

  it("descends into a container whose table entry reuses the nested item's ID", async () => {
    const x = await sign('inside a mislabeled container');
    const container = await sign(rawBundle([entry(x)]), true);
    // The root's table lists the container under X's ID.
    const root = newRoot(
      rawBundle([entry(a), { id: x.id, bytes: container.getRaw() }]),
    );
    const containerStart = 32 + 64 * 2 + a.getRaw().length;
    const xStart = containerStart + headerOf(container).length + 32 + 64;
    const where = {
      itemOffset: xStart,
      dataOffset: xStart + headerOf(x).length,
    };
    assert.deepEqual(
      await locate(x.id, { rootTxId: root, rootOffset: xStart }),
      found(root, x, where, undefined),
    );
    // A data offset alone, or no offset: the container fails as the item,
    // and its nested item is still found.
    assert.deepEqual(
      await locate(x.id, { rootTxId: root, rootDataOffset: where.dataOffset }),
      found(root, x, where, undefined),
    );
    assert.deepEqual(
      await locate(x.id, { rootTxId: root }),
      found(root, x, where, undefined),
    );
  });

  it('verifies the copy a hint names by item offset alone', async () => {
    const bytes = rawBundle([entry(a), entry(b), entry(a)]);
    const root = newRoot(bytes);
    const first = 32 + 64 * 3;
    const second = first + a.getRaw().length + b.getRaw().length;
    const where = (itemOffset: number) => ({
      itemOffset,
      dataOffset: itemOffset + headerOf(a).length,
    });
    assert.deepEqual(
      await locate(a.id, { rootTxId: root, rootOffset: second }),
      found(root, a, where(second), [root]),
    );
    assert.deepEqual(
      await locate(a.id, { rootTxId: root, rootOffset: first }),
      found(root, a, where(first), [root]),
    );
    // Neither offset: the first copy, by ID.
    assert.deepEqual(
      await locate(a.id, { rootTxId: root }),
      found(root, a, where(first), [root]),
    );
    // An offset that is not a copy of the item: a miss, never another copy.
    assert.deepEqual(
      await locate(a.id, { rootTxId: root, rootOffset: first + 1 }),
      { outcome: 'mismatch' },
    );
  });

  it('skips an entry too short for the type field without reading its neighbor', async () => {
    // The neighbor starts with bytes that read as signature type 999.
    const neighbor = Buffer.concat([
      Buffer.from([0xe7, 0x03]),
      randomBytes(100),
    ]);
    const id = randomBytes(32).toString('base64url');
    const root = newRoot(
      rawBundle([
        { id, bytes: Buffer.from([0xe7]) },
        { id: randomBytes(32).toString('base64url'), bytes: neighbor },
      ]),
    );
    const before = decoys;
    assert.deepEqual(await locate(id, { rootTxId: root }), {
      outcome: 'not_found',
    });
    assert.equal(decoys - before, 1, 'counted as a decoy, not unverifiable');
  });

  it('propagates a failed read of a candidate header: neither a decoy nor not_found', async () => {
    const root = newRoot(rawBundle([entry(a)]));
    failingReads.add(`${root}:${32 + 64}`);
    const before = decoys;
    try {
      await assert.rejects(
        () => locate(a.id, { rootTxId: root }),
        /status code 503/,
      );
    } finally {
      failingReads.clear();
    }
    assert.equal(decoys, before);
  });

  it('propagates a failed read of a nested bundle header: not a non-bundle', async () => {
    const container = await sign(rawBundle([entry(victim)]), true);
    const root = newRoot(rawBundle([entry(container)]));
    failingReads.add(`${root}:${32 + 64}`);
    try {
      await assert.rejects(
        () => locate(victim.id, { rootTxId: root }),
        /status code 503/,
      );
    } finally {
      failingReads.clear();
    }
    // Readable again, the same walk finds it.
    assert.equal(
      (await locate(victim.id, { rootTxId: root })).outcome,
      'found',
    );
  });

  it('evicts a rejected hint from the hint cache, and keeps an accepted one', async () => {
    const hintCache = new Map<string, RootTxLookupResult>();
    let peerAsks = 0;
    const askPeer = (hint: RootTxLookupResult) => async () => {
      const cached = hintCache.get(victim.id);
      if (cached !== undefined) return cached;
      peerAsks++;
      hintCache.set(victim.id, hint);
      return hint;
    };
    const locator = locatorWith();
    const run = (hint: RootTxLookupResult) =>
      locateFromRemoteHint({
        id: victim.id,
        lookupHint: askPeer(hint),
        locate: (args) =>
          locator.locate({
            ...args,
            rootDataSize: roots.get(args.rootTxId)?.length ?? 0,
          }),
        signal: new AbortController().signal,
        onHintRejected: () => hintCache.delete(victim.id),
      });

    // A wrong root: rejected and evicted, so the next attempt asks again.
    assert.equal((await run({ rootTxId: honest })).outcome, 'not_found');
    assert.equal(hintCache.has(victim.id), false);
    const real = newRoot(rawBundle([entry(victim)]));
    assert.equal((await run({ rootTxId: real })).outcome, 'found');
    assert.equal(peerAsks, 2);
    // Accepted: kept.
    assert.equal(hintCache.get(victim.id)?.rootTxId, real);
  });

  it('fails on a short read rather than parsing partial bytes', async () => {
    const root = newRoot(rawBundle([entry(a)]));
    shortRoots.add(root);
    await assert.rejects(() => locate(a.id, { rootTxId: root }), /Short read/);
  });

  it('a real walk aborted by the deadline releases the slot and stops reading', async () => {
    const items = await Promise.all(
      Array.from({ length: 30 }, (_, i) => sign(`filler ${i}`)),
    );
    const root = newRoot(rawBundle(items.map(entry)));
    const locator = locatorWith();
    const outcomes: RemoteOffsetsOutcome[] = [];
    const lookup = new RemoteOffsetsLookup({
      enabled: true,
      maxConcurrency: 1,
      negativeCacheTtlMs: 30_000,
      timeoutMs: 80,
      ratePerMinute: 120,
      onOutcome: (o) => outcomes.push(o),
      resolve: (id, signal) =>
        locateFromRemoteHint({
          id,
          signal,
          lookupHint: async () => ({ rootTxId: root }),
          locate: (args) =>
            locator.locate({ ...args, rootDataSize: roots.get(root)!.length }),
        }),
    });
    readDelayMs = 20;
    try {
      const readsBefore = reads;
      const missing = randomBytes(32).toString('base64url');
      assert.equal(await lookup.lookup(missing), undefined);
      assert.deepEqual(outcomes, ['timeout']);
      await tick();
      assert.equal(lookup.inFlightCount, 0);
      const readsAtDeadline = reads;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(reads, readsAtDeadline, 'no chunk reads after the deadline');
      assert.ok(readsAtDeadline - readsBefore < 30, 'the walk was cut short');
    } finally {
      readDelayMs = 0;
    }
  });

  it('a positive cache hit spends no token and does no work', async () => {
    let resolves = 0;
    let tokens = 1;
    const locator = locatorWith();
    const lookup = new RemoteOffsetsLookup({
      enabled: true,
      maxConcurrency: 8,
      negativeCacheTtlMs: 30_000,
      timeoutMs: 10_000,
      ratePerMinute: 120,
      rateLimiter: {
        tryRemoveTokens: () => tokens-- > 0,
      },
      resolve: (id, signal) => {
        resolves++;
        return locateFromRemoteHint({
          id,
          signal,
          lookupHint: async () => ({ rootTxId: honest }),
          locate: (args) =>
            locator.locate({
              ...args,
              rootDataSize: roots.get(honest)!.length,
            }),
        });
      },
    });
    const readsBefore = reads;
    const first = await lookup.lookup(a.id);
    const readsAfterFirst = reads;
    const second = await lookup.lookup(a.id);
    assert.deepEqual(second, first);
    assert.equal(first?.rootDataOffset, at.a.dataOffset);
    assert.equal(resolves, 1);
    assert.ok(readsAfterFirst > readsBefore);
    assert.equal(reads, readsAfterFirst);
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

  it('gives up at the deadline and negative-caches, without making the caller wait', async () => {
    const { lookup, signals, outcomes } = createLookup({
      timeoutMs: 20,
      resolve: (_id, signal) => {
        signals.push(signal);
        return new Promise(() => undefined); // never settles
      },
    });
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(outcomes, ['timeout']);
    await lookup.lookup(ITEM_ID);
    assert.equal(outcomes[1], 'negative_cached');
  });

  it('a deadline-abandoned lookup holds its slot until its source settles', async () => {
    const source = deferred<RemoteLocateOutcome>();
    const { lookup, calls, outcomes } = createLookup({
      timeoutMs: 20,
      maxConcurrency: 1,
      // Ignores the signal, as Turbo and remote CDB64 do.
      resolve: (id) => {
        calls.push(id);
        return calls.length === 1 ? source.promise : Promise.resolve(NOT_FOUND);
      },
    });
    const started = Date.now();
    assert.equal(await lookup.lookup(ITEM_ID), undefined);
    assert.ok(Date.now() - started < 1000, 'the caller did not wait');
    assert.equal(lookup.inFlightCount, 1, 'slot still held');
    assert.equal(await lookup.lookup(OTHER_ID), undefined);
    assert.equal(outcomes.at(-1), 'saturated');
    assert.deepEqual(calls, [ITEM_ID]);

    source.resolve(FOUND);
    await tick();
    assert.equal(lookup.inFlightCount, 0, 'released once the source settled');
    await lookup.lookup(OTHER_ID);
    assert.deepEqual(calls, [ITEM_ID, OTHER_ID]);
  });

  it('abandons a lookup when its only client goes away; the slot frees when the source stops', async () => {
    const { lookup, signals, outcomes, calls } = createLookup({
      resolve: (id, signal) => {
        calls.push(id);
        signals.push(signal);
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        );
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

  it('spends no token, cache or coalescing on a non-canonical alias', async () => {
    let tokens = 0;
    const { lookup, calls, outcomes } = createLookup({
      rateLimiter: {
        tryRemoveTokens: () => {
          tokens++;
          return true;
        },
      },
    });
    const alias = aliasOf(ITEM_ID);
    assert.equal(lookup.forRequest(alias, 0), undefined);
    assert.equal(await lookup.lookup(alias), undefined);
    assert.equal(tokens, 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(outcomes, []);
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

describe('offsetsRequestHops', () => {
  it('allows the remote step only for an absent header or a valid zero', () => {
    assert.equal(offsetsRequestHops(undefined), 0);
    assert.equal(offsetsRequestHops('0'), 0);
    assert.equal(offsetsRequestHops('00'), 0);
    assert.equal(offsetsRequestHops('\t0 '), 0, 'HTTP whitespace');
    assert.equal(
      offsetsRequestHops('\u00a00'),
      1,
      'a non-breaking space is not HTTP whitespace',
    );
    assert.equal(offsetsRequestHops('0\u2003'), 1);
    for (const value of [
      '1',
      '99999999999999999999',
      'abc',
      '',
      '-0',
      '0x0',
      '1.0',
      '0abc',
    ]) {
      assert.equal(offsetsRequestHops(value), 1, value);
    }
    assert.equal(offsetsRequestHops(['0', '0']), 1, 'repeated header');
  });

  it('never offers the remote lookup to a forwarded or malformed request', () => {
    const { lookup } = createLookup();
    assert.notEqual(
      lookup.forRequest(ITEM_ID, offsetsRequestHops(undefined)),
      undefined,
    );
    assert.notEqual(
      lookup.forRequest(ITEM_ID, offsetsRequestHops('0')),
      undefined,
    );
    for (const value of ['1', '99999999999999999999', 'abc']) {
      assert.equal(
        lookup.forRequest(ITEM_ID, offsetsRequestHops(value)),
        undefined,
        value,
      );
    }
  });
});

describe('RemoteOffsetsLookup races and conflicts', () => {
  it('a request arriving after the last waiter left starts a fresh lookup', async () => {
    const calls: number[] = [];
    const lookup = new RemoteOffsetsLookup({
      enabled: true,
      maxConcurrency: 8,
      negativeCacheTtlMs: 30_000,
      timeoutMs: 10_000,
      ratePerMinute: 120,
      resolve: (_id, signal) => {
        calls.push(1);
        if (calls.length === 1) {
          return new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason)),
          );
        }
        return Promise.resolve(FOUND);
      },
    });
    const client = new AbortController();
    const first = lookup.lookup(ITEM_ID, client.signal);
    client.abort();
    assert.equal(await first, undefined);
    // Whether or not the abandoned lookup has settled yet, a new request
    // must not join it.
    assert.deepEqual(await lookup.lookup(ITEM_ID), LOCATION);
    assert.equal(calls.length, 2);
  });

  it('aborts leftover source work once the lookup has its answer', async () => {
    const signals: AbortSignal[] = [];
    const lookup = new RemoteOffsetsLookup({
      enabled: true,
      maxConcurrency: 8,
      negativeCacheTtlMs: 30_000,
      timeoutMs: 10_000,
      ratePerMinute: 120,
      // As when a circuit breaker timed out on a peer request and the
      // composite moved on: the request is still bound to the signal.
      resolve: async (_id, signal) => {
        signals.push(signal);
        return FOUND;
      },
    });
    assert.deepEqual(await lookup.lookup(ITEM_ID), LOCATION);
    await tick();
    assert.equal(signals[0].aborted, true, 'leftover work is aborted');
    assert.equal(lookup.inFlightCount, 0);
  });

  it('rejects a location in another root than the local one', async () => {
    const outcomes: RemoteOffsetsOutcome[] = [];
    const lookup = new RemoteOffsetsLookup({
      enabled: true,
      maxConcurrency: 8,
      negativeCacheTtlMs: 30_000,
      timeoutMs: 10_000,
      ratePerMinute: 120,
      onOutcome: (o) => outcomes.push(o),
      resolve: async () => FOUND,
    });
    const conflicting = lookup.forRequest(ITEM_ID, 0, undefined, OTHER_ID);
    assert.equal(await conflicting?.(), undefined);
    assert.ok(outcomes.includes('conflict'));
    const agreeing = lookup.forRequest(ITEM_ID, 0, undefined, ROOT_TX_ID);
    assert.deepEqual(await agreeing?.(), LOCATION);
  });
});

describe('offsets response caching', () => {
  const app = express();
  app.get('/no-store', (_req, res) => sendRootTxOffsetsNotFound(res, 30, true));
  app.get('/local', (_req, res) => sendRootTxOffsetsNotFound(res, 30, false));
  app.get('/found', (_req, res) =>
    sendRootTxOffsets(res, { rootTxId: ROOT_TX_ID }, 60),
  );

  it('sends no-store for a 404 that depends on the remote step, and no Vary', async () => {
    const res = await request(app).get('/no-store');
    assert.equal(res.status, 404);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['vary'], undefined);
  });

  it('keeps the revalidatable 404 otherwise, with no Vary', async () => {
    const res = await request(app).get('/local');
    assert.equal(res.status, 404);
    assert.equal(
      res.headers['cache-control'],
      'public, max-age=30, must-revalidate',
    );
    assert.equal(res.headers['vary'], undefined);
  });

  it("leaves a 200's caching as it was, with no Vary", async () => {
    const res = await request(app).get('/found');
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'public, max-age=60');
    assert.equal(res.headers['vary'], undefined);
  });

  it('decides no-store only for 404s that depend on the remote step', () => {
    // Offered and missed.
    assert.equal(
      offsetsNotFoundNoStore({
        remoteOffered: true,
        remoteEnabled: true,
        hops: 0,
      }),
      true,
    );
    // Withheld because of X-AR-IO-Hops while enabled.
    assert.equal(
      offsetsNotFoundNoStore({
        remoteOffered: false,
        remoteEnabled: true,
        hops: 1,
      }),
      true,
    );
    // Enabled, hop 0, not offered (a non-canonical alias): not hop-dependent.
    assert.equal(
      offsetsNotFoundNoStore({
        remoteOffered: false,
        remoteEnabled: true,
        hops: 0,
      }),
      false,
    );
    // Feature off: nothing depends on hops.
    for (const hops of [0, 1]) {
      assert.equal(
        offsetsNotFoundNoStore({
          remoteOffered: false,
          remoteEnabled: false,
          hops,
        }),
        false,
      );
    }
  });
});

describe('remote offsets configuration', () => {
  const DEFAULTED = [
    'OFFSETS_REMOTE_LOOKUP_ENABLED',
    'OFFSETS_REMOTE_LOOKUP_SOURCES',
    'OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY',
    'OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE',
    'OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS',
    'OFFSETS_REMOTE_NEGATIVE_CACHE_TTL_MS',
    'OFFSETS_REMOTE_VERIFY_MAX_BYTES',
  ];
  /**
   * Imports a fresh config with the remote offsets settings unset except
   * `env`, restoring the process environment afterwards.
   */
  const load = async (env: Record<string, string>) => {
    const saved: Record<string, string | undefined> = {};
    for (const key of new Set([...DEFAULTED, ...Object.keys(env)])) {
      saved[key] = process.env[key];
      if (key in env) {
        process.env[key] = env[key];
      } else {
        delete process.env[key];
      }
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
    assert.equal(config.OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY, 2);
    assert.equal(config.OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE, 120);
    assert.equal(config.OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS, 10000);
    assert.equal(config.OFFSETS_REMOTE_NEGATIVE_CACHE_TTL_MS, 30000);
    assert.equal(config.OFFSETS_REMOTE_VERIFY_MAX_BYTES, 10485760);
  });

  for (const [name, value] of [
    ['OFFSETS_REMOTE_LOOKUP_MAX_CONCURRENCY', '0'],
    ['OFFSETS_REMOTE_LOOKUP_RATE_PER_MINUTE', 'lots'],
    ['OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS', '-5'],
    ['OFFSETS_REMOTE_NEGATIVE_CACHE_TTL_MS', '1.5'],
    ['OFFSETS_REMOTE_VERIFY_MAX_BYTES', '0'],
  ]) {
    it(`fails startup on ${name}=${value}`, async () => {
      await assert.rejects(
        () => load({ [name]: value }),
        new RegExp(`${name} must be a positive integer, got: ${value}`),
      );
    });
  }

  it('fails startup on a lookup deadline above the Node timer limit', async () => {
    await assert.rejects(
      () => load({ OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS: '2147483648' }),
      /OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS must be at most 2147483647, got: 2147483648/,
    );
    const config = await load({
      OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS: '2147483647',
    });
    assert.equal(config.OFFSETS_REMOTE_LOOKUP_TIMEOUT_MS, 2147483647);
  });

  it('fails startup on any source but peers, including turbo and cdb64-remote', async () => {
    for (const value of [
      'turbo',
      'cdb64-remote',
      'peers,turbo',
      'peers,cdb64-remote',
      'peers,graphql',
      'gateways',
      ',',
    ]) {
      await assert.rejects(
        () => load({ OFFSETS_REMOTE_LOOKUP_SOURCES: value }),
        /OFFSETS_REMOTE_LOOKUP_SOURCES supports only \[peers\], got: /,
        value,
      );
    }
  });

  it('accepts peers', async () => {
    const config = await load({ OFFSETS_REMOTE_LOOKUP_SOURCES: ' peers ' });
    assert.deepEqual([...config.OFFSETS_REMOTE_LOOKUP_SOURCES], ['peers']);
  });
});
